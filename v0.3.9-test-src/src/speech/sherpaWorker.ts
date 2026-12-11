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

export type WorkerIn =
  | { type: 'init'; baseUrl: string; files: Record<string, ArrayBuffer>; hotwords: string }
  | { type: 'start'; id: number }
  | { type: 'audio'; id: number; sampleRate: number; samples: Float32Array }
  | { type: 'stop'; id: number }
  | { type: 'abort'; id: number };

export type WorkerOut =
  | { type: 'ready'; ms: number; heapMb: number }
  | { type: 'failed'; message: string }
  | { type: 'partial'; id: number; text: string }
  | { type: 'final'; id: number; text: string; why: 'endpoint' | 'stop' }
  | { type: 'log'; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope & {
  Module: EmModule;
  createOnlineRecognizer: (m: EmModule, config: unknown) => SherpaRecognizer;
};
const post = (m: WorkerOut) => ctx.postMessage(m);

const WASM = 'sherpa-onnx-wasm-main-asr.wasm';
let recognizer: SherpaRecognizer | null = null;
let stream: SherpaStream | null = null;
let current = 0;
let lastText = '';
/** the stream's sample rate: it must never change within one stream (the engine stops if it does) */
let streamRate = 16000;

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
        recognizer = ctx.createOnlineRecognizer(M, config(msg.hotwords));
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

ctx.onmessage = (e: MessageEvent<WorkerIn>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init': init(msg); break;
      case 'start':
        if (!recognizer) { post({ type: 'failed', message: 'engine not ready' }); return; }
        stream?.free();
        stream = recognizer.createStream();
        current = msg.id;
        lastText = '';
        break;
      case 'audio':
        if (msg.id !== current || !stream) return;
        streamRate = msg.sampleRate;
        stream.acceptWaveform(msg.sampleRate, msg.samples);
        drain(msg.id);
        break;
      case 'stop':
        if (msg.id !== current || !stream) return;
        // a little silence lets the last sound be worked out
        stream.acceptWaveform(streamRate, new Float32Array(Math.round(streamRate / 2)));
        stream.inputFinished();
        while (recognizer!.isReady(stream)) recognizer!.decode(stream);
        finish(msg.id, 'stop');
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
