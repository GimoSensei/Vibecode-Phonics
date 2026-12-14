/**
 * v0.3.9.Test: runs the sherpa-onnx speech recogniser in a background worker, so the page stays
 * smooth while it listens. Everything happens on the iPad: no audio leaves the device.
 *
 * Messages in:  init (model files + word list), start, audio (microphone samples), stop, abort
 * Messages out: ready, failed, partial (text so far), final (finished text), log
 */
/// <reference lib="webworker" />

interface SherpaStream {
  acceptWaveform(sampleRate: number, samples: Float32Array): void;
  inputFinished(): void;
  free(): void;
}
interface SherpaRecognizer {
  createStream(): SherpaStream;
  isReady(s: SherpaStream): boolean;
  decode(s: SherpaStream): void;
  isEndpoint(s: SherpaStream): boolean;
  reset(s: SherpaStream): void;
  getResult(s: SherpaStream): { text: string };
}
interface EmModule {
  locateFile?: (path: string) => string;
  onRuntimeInitialized?: () => void;
  onAbort?: (what: unknown) => void;
  print?: (t: string) => void;
  printErr?: (t: string) => void;
  FS_createPath(parent: string, name: string, r: boolean, w: boolean): void;
  FS_createDataFile(parent: string, name: string, data: Uint8Array, r: boolean, w: boolean, o: boolean): void;
  HEAP8: Int8Array;
  wasmBinary?: ArrayBuffer;
}

/**
 * zipformer: small streaming model (44 MB), shows words while the student talks.
 * moonshine: v0.3.9.Test-2, a model made for short clips (124 MB), checks each recording at the end.
 * vosk: v0.3.9.Test-4, Kaldi via vosk-browser, limited to the lesson's words (see voskBackend.ts).
 */
export type EngineName = 'zipformer' | 'moonshine' | 'vosk';
/** the engines that run in this worker (Vosk runs in vosk-browser's own worker) */
export type SherpaEngineName = Exclude<EngineName, 'vosk'>;

export type WorkerIn =
  | { type: 'init'; engine: SherpaEngineName; baseUrl: string; files: Record<string, ArrayBuffer>; hotwords: string }
  | { type: 'start'; id: number }
  | { type: 'audio'; id: number; sampleRate: number; samples: Float32Array }
  | { type: 'stop'; id: number }
  | { type: 'abort'; id: number }
  /** v0.3.9.Test-2: the whole try's recording, decoded by the browser, checked in one go */
  | { type: 'file'; id: number; sampleRate: number; samples: Float32Array };

export type WorkerOut =
  | { type: 'ready'; ms: number; heapMb: number }
  | { type: 'failed'; message: string }
  | { type: 'partial'; id: number; text: string }
  | { type: 'final'; id: number; text: string; why: 'endpoint' | 'stop' }
  | { type: 'fileResult'; id: number; text: string; ms: number; gain: number }
  | { type: 'log'; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope & {
  Module: EmModule;
  createOnlineRecognizer: (m: EmModule, config: unknown) => SherpaRecognizer;
  OfflineRecognizer: new (config: unknown, m: EmModule) => OfflineRecognizer;
};
interface OfflineStream { acceptWaveform(sampleRate: number, samples: Float32Array): void; free(): void }
interface OfflineRecognizer { createStream(): OfflineStream; decode(s: OfflineStream): void; getResult(s: OfflineStream): { text: string } }
const post = (m: WorkerOut) => ctx.postMessage(m);

const WASM = 'sherpa-onnx-wasm-main-asr.wasm';
let recognizer: SherpaRecognizer | null = null;
let offline: OfflineRecognizer | null = null;
let engineName: SherpaEngineName = 'zipformer';
/**
 * v0.3.9.Test-2: silence put before the sound. The streaming model loses the first sound of a
 * word without it ("sun" heard as "n"); tests showed it needs about a second.
 */
const LEAD_IN_S = 1.0;
let stream: SherpaStream | null = null;
let current = 0;
let lastText = '';
/** the stream's sample rate: it must never change within one stream (the engine stops if it does) */
let streamRate = 16000;
/** whether the live stream has had any sound yet */
let started = false;

function config(hotwords: string) {
  const hot = hotwords.trim();
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: '/m/encoder.int8.onnx', decoder: '/m/decoder.int8.onnx', joiner: '/m/joiner.int8.onnx' },
      paraformer: { encoder: '', decoder: '' },
      zipformer2Ctc: { model: '' },
      nemoCtc: { model: '' },
      toneCtc: { model: '' },
      tokens: '/m/tokens.txt',
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
      modelType: '',
      modelingUnit: '',
      bpeVocab: '',
    },
    // beam search is needed for the lesson's words to get a boost
    decodingMethod: 'modified_beam_search',
    maxActivePaths: 4,
    enableEndpoint: 1,
    // finished when: 3 s of silence with nothing said, or 0.8 s of silence after speech, or 8 s in all
    rule1MinTrailingSilence: 3.0,
    rule2MinTrailingSilence: 0.8,
    rule3MinUtteranceLength: 8,
    hotwordsFile: '',
    hotwordsScore: 2.0,
    hotwordsBuf: hot,
    hotwordsBufSize: hot ? new TextEncoder().encode(hot).length : 0,
    ctcFstDecoderConfig: { graph: '', maxActive: 3000 },
    ruleFsts: '',
    ruleFars: '',
  };
}

function init(msg: Extract<WorkerIn, { type: 'init' }>): void {
  const t0 = performance.now();
  engineName = msg.engine;
  ctx.Module = {
    // the engine itself comes from the iPad's saved copy, not a new download
    wasmBinary: msg.files[WASM],
    locateFile: (p: string) => msg.baseUrl + p,
    print: () => { /* quiet */ },
    printErr: (t: string) => post({ type: 'log', message: `engine: ${t}` }),
    onAbort: (what: unknown) => post({ type: 'failed', message: `engine stopped: ${String(what)}` }),
    onRuntimeInitialized: () => {
      try {
        const M = ctx.Module;
        M.FS_createPath('/', 'm', true, true);
        for (const [name, buf] of Object.entries(msg.files)) if (name !== WASM) M.FS_createDataFile('/m', name, new Uint8Array(buf), true, false, false);
        if (msg.engine === 'moonshine') {
          // the engine script declares this as a class, which isn't a property of `self`
          const Offline = new Function('return OfflineRecognizer')() as typeof ctx.OfflineRecognizer;
          offline = new Offline({
            featConfig: { sampleRate: 16000, featureDim: 80 },
            modelConfig: {
              moonshine: { preprocessor: '/m/preprocess.onnx', encoder: '/m/encode.int8.onnx', uncachedDecoder: '/m/uncached_decode.int8.onnx', cachedDecoder: '/m/cached_decode.int8.onnx' },
              tokens: '/m/tokens.txt', numThreads: 1, provider: 'cpu', debug: 0,
            },
            decodingMethod: 'greedy_search',
          }, M);
        } else {
          recognizer = ctx.createOnlineRecognizer(M, config(msg.hotwords));
        }
        post({ type: 'ready', ms: Math.round(performance.now() - t0), heapMb: Math.round(M.HEAP8.length / 1e6) });
      } catch (e) {
        post({ type: 'failed', message: e instanceof Error ? e.message : String(e) });
      }
    },
  } as unknown as EmModule;
  try {
    ctx.importScripts(msg.baseUrl + 'sherpa-onnx-wasm-main-asr.js', msg.baseUrl + 'sherpa-onnx-asr.js');
  } catch (e) {
    post({ type: 'failed', message: `could not load the engine files: ${e instanceof Error ? e.message : String(e)}` });
  }
}

function drain(id: number): void {
  if (!recognizer || !stream) return;
  while (recognizer.isReady(stream)) recognizer.decode(stream);
  const text = recognizer.getResult(stream).text.trim();
  if (text !== lastText) {
    lastText = text;
    post({ type: 'partial', id, text });
  }
  if (recognizer.isEndpoint(stream)) {
    // the student stopped talking (or the time ran out): hand back what was heard
    finish(id, 'endpoint');
  }
}

function finish(id: number, why: 'endpoint' | 'stop'): void {
  if (!recognizer || !stream) return;
  const text = recognizer.getResult(stream).text.trim();
  stream.free();
  stream = null;
  post({ type: 'final', id, text, why });
}

/** The part of a recording with talking in it, plus a quarter of a second either side. */
function talkingPart(x: Float32Array, rate: number): Float32Array {
  const frame = Math.max(1, Math.round(rate * 0.02));
  const n = Math.floor(x.length / frame);
  if (n < 3) return x;
  const rms = new Float32Array(n);
  let top = 0;
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * frame; i < (f + 1) * frame; i++) sum += x[i]! * x[i]!;
    rms[f] = Math.sqrt(sum / frame);
    if (rms[f]! > top) top = rms[f]!;
  }
  const limit = Math.max(0.003, top * 0.1);
  let first = -1;
  let last = -1;
  for (let f = 0; f < n; f++) if (rms[f]! > limit) { if (first < 0) first = f; last = f; }
  if (first < 0) return x;
  const margin = Math.round(rate * 0.25);
  const a = Math.max(0, first * frame - margin);
  const b = Math.min(x.length, (last + 1) * frame + margin);
  return x.subarray(a, b);
}

/**
 * Checks a whole recording at once, in its own stream, so it never mixes with the live one.
 * Quiet recordings are made louder first (the mic's own volume control is off).
 */
function checkRecording(msg: Extract<WorkerIn, { type: 'file' }>): void {
  if (!recognizer && !offline) { post({ type: 'fileResult', id: msg.id, text: '', ms: 0, gain: 1 }); return; }
  const t0 = performance.now();
  const x = msg.samples;
  let peak = 0;
  for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]!); if (v > peak) peak = v; }
  const gain = peak > 0.001 && peak < 0.5 ? Math.min(0.5 / peak, 20) : 1;
  if (gain !== 1) for (let i = 0; i < x.length; i++) x[i] = x[i]! * gain;
  const rate = msg.sampleRate;
  if (offline) {
    // Moonshine hears nothing when a word comes after a long silence: keep only the talking part
    const part = talkingPart(x, rate);
    const o = offline.createStream();
    const pad = Math.round(rate * 0.3);
    const all = new Float32Array(pad + part.length + pad);
    all.set(part, pad);
    o.acceptWaveform(rate, all);
    offline.decode(o);
    const text = offline.getResult(o).text.trim();
    o.free();
    post({ type: 'fileResult', id: msg.id, text, ms: Math.round(performance.now() - t0), gain: Math.round(gain * 10) / 10 });
    return;
  }
  const rec = recognizer!;
  const s = rec.createStream();
  const y = talkingPart(x, rate);
  // silence before and after helps the first and last sounds
  s.acceptWaveform(rate, new Float32Array(Math.round(rate * LEAD_IN_S)));
  for (let i = 0; i < y.length; i += rate) s.acceptWaveform(rate, y.subarray(i, Math.min(i + rate, y.length)));
  s.acceptWaveform(rate, new Float32Array(Math.round(rate * 0.6)));
  s.inputFinished();
  while (rec.isReady(s)) rec.decode(s);
  const text = rec.getResult(s).text.trim();
  s.free();
  post({ type: 'fileResult', id: msg.id, text, ms: Math.round(performance.now() - t0), gain: Math.round(gain * 10) / 10 });
}

ctx.onmessage = (e: MessageEvent<WorkerIn>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init': init(msg); break;
      case 'start':
        if (engineName === 'moonshine') { current = msg.id; return; }
        if (!recognizer) { post({ type: 'failed', message: 'engine not ready' }); return; }
        stream?.free();
        stream = recognizer.createStream();
        current = msg.id;
        lastText = '';
        started = false;
        break;
      case 'audio':
        if (msg.id !== current || !stream) return;
        if (!started) {
          // v0.3.9.Test-2: start with a moment of silence. Without it the model misses the
          // first sound of a word said straight away ("sun" heard as "n").
          started = true;
          stream.acceptWaveform(msg.sampleRate, new Float32Array(Math.round(msg.sampleRate * LEAD_IN_S)));
        }
        streamRate = msg.sampleRate;
        stream.acceptWaveform(msg.sampleRate, msg.samples);
        drain(msg.id);
        break;
      case 'stop':
        // moonshine has no live stream: the recording is checked next
        if (engineName === 'moonshine') { if (msg.id === current) post({ type: 'final', id: msg.id, text: '', why: 'stop' }); return; }
        if (msg.id !== current || !stream) return;
        // a little silence lets the last sound be worked out
        stream.acceptWaveform(streamRate, new Float32Array(Math.round(streamRate / 2)));
        stream.inputFinished();
        while (recognizer!.isReady(stream)) recognizer!.decode(stream);
        finish(msg.id, 'stop');
        break;
      case 'file':
        checkRecording(msg);
        break;
      case 'abort':
        if (msg.id !== current) return;
        stream?.free();
        stream = null;
        break;
    }
  } catch (err) {
    post({ type: 'log', message: `engine error: ${err instanceof Error ? err.message : String(err)}` });
  }
};
