/**
 * v0.3.9.Test: a speech engine that runs on the iPad itself (sherpa-onnx), in place of Safari's
 * speech service. It implements the same SpeechEngine interface as WebSpeechEngine, so the
 * existing listening logic (ListenAttempt) and scoring are used unchanged.
 *
 * Each try: open the microphone, record it, and also stream the sound live to the background
 * worker (for the words-so-far display and to notice when the student stops). When the try ends,
 * the whole recording is checked once more and that result is the one marked. Everything is
 * logged so mic problems can be compared with v0.3.9.
 *
 * v0.3.9.Test-2: on iPad the live sound could reach the engine at the wrong speed or with gaps
 * ("sun" heard as "n"). The recording doesn't go through that path, so it stays correct.
 */
import type { EngineHandlers, SpeechEngine, SpeechErrorCode, StartOptions } from './types';
import type { EngineName, SherpaEngineName, WorkerIn, WorkerOut } from './sherpaWorker';

/** Anything that speaks the worker's messages: the sherpa-onnx worker, or VoskBackend. */
export interface EngineBackend {
  postMessage(m: WorkerIn, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<WorkerOut>) => void): void;
}
import { log } from '../app/log';

type Status = 'idle' | 'opening' | 'listening' | 'finishing';

/** Longest a try may last before the engine finishes it itself (the page's own limit is longer). */
export const MAX_TRY_MS = 8000;

/**
 * v0.3.9.Test-2: the mic's sound on iPad, as the engine receives it. "Raw" switches off the
 * iPad's voice processing (noise and echo removal, automatic volume), which on some iPads
 * swallows the start of a word. Nothing is played while listening, so echo removal isn't needed.
 */
const MIC_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1,
};

function pickRecorderType(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const t of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
    try { if (MediaRecorder.isTypeSupported(t)) return t; } catch { /* ignore */ }
  }
  return '';
}

/**
 * Lower case, no punctuation. The streaming model often adds a stray sound before a word
 * ("t hamburger", "'s french fries"): a lone letter or "'s" at the start is dropped.
 */
/** What the Vosk engine reports for a sound that is not one of the lesson's words. */
export const UNKNOWN_SOUND = 'not a lesson word';

export function cleanText(t: string): string {
  const words = t.toLowerCase().replace(/[^a-z' ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  while (words.length > 1 && (words[0] === "'s" || /^[b-hj-z]$/.test(words[0]!))) words.shift();
  return words.join(' ');
}

/** Collects the mic's sound in blocks of 4096 samples, away from the page's main work. */
const WORKLET_SOURCE = `
class BaroMic extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(4096); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('baro-mic', BaroMic);
`;

async function makeWorkletNode(ac: AudioContext, onBlock: (b: Float32Array) => void): Promise<AudioWorkletNode> {
  if (!ac.audioWorklet || typeof AudioWorkletNode === 'undefined') throw new Error('not supported');
  const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
  try {
    await Promise.race([
      ac.audioWorklet.addModule(url),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 1500)),
    ]);
  } finally {
    URL.revokeObjectURL(url);
  }
  const node = new AudioWorkletNode(ac, 'baro-mic', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
  node.port.onmessage = (e: MessageEvent<Float32Array>) => onBlock(e.data);
  return node;
}

export class SherpaEngine implements SpeechEngine {
  readonly kind = 'sherpa' as const;
  readonly available = true;
  /**
   * v0.3.9.Test-2: what the student should do now, for the on-screen cue.
   * opening = wait, listening = speak now, checking = wait for the mark, idle = done.
   */
  onPhase?: (phase: 'opening' | 'listening' | 'checking' | 'idle') => void;
  /** loudness of the latest sound block, 0 to 1 (for the "I can hear you" bar) */
  onLevel?: (level: number) => void;
  private setStatus(st: Status): void {
    if (st === this.status) return;
    this.status = st;
    this.onPhase?.(st === 'finishing' ? 'checking' : st);
  }
  private h: EngineHandlers = {};
  private id = 0;
  private status: Status = 'idle';
  private audio: AudioContext | null = null;
  private mic: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioNode | null = null;
  private path: 'worklet' | 'script' = 'script';
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private recorderStopped: Promise<void> | null = null;
  private tapAt = 0;
  private openedAt = 0;
  private firstSoundAt = 0;
  private liveEndAt = 0;
  private peak = 0;
  private samplesSent = 0;
  private zeroBuffers = 0;
  private sawAudio = false;
  private liveText = '';
  private maxTimer: ReturnType<typeof setTimeout> | undefined;
  /** v0.3.9.Test-2: simple "is someone talking" check, for the engine with no live words */
  private vad = { floor: 1, blocks: 0, speechBlocks: 0, quietMs: 0, spoke: false };
  private fileWaiters = new Map<number, (r: { text: string; ms: number; gain: number }) => void>();

  constructor(private readonly worker: EngineBackend, readonly engineName: EngineName = 'zipformer') {
    worker.addEventListener('message', (e: MessageEvent<WorkerOut>) => this.onWorker(e.data));
  }

  setHandlers(h: EngineHandlers): void { this.h = h; }

  start(_opts: StartOptions): void {
    if (this.status !== 'idle') this.release('restarted');
    const id = ++this.id;
    this.setStatus('opening');
    this.tapAt = performance.now();
    this.firstSoundAt = 0;
    this.liveEndAt = 0;
    this.peak = 0;
    this.samplesSent = 0;
    this.zeroBuffers = 0;
    this.sawAudio = false;
    this.liveText = '';
    this.vad = { floor: 1, blocks: 0, speechBlocks: 0, quietMs: 0, spoke: false };
    this.post({ type: 'start', id });
    void this.openMic(id);
  }

  /** Finish now and check what was said (the student tapped again, or the time is up). */
  stop(): void {
    if (this.status !== 'opening' && this.status !== 'listening') return;
    this.setStatus('finishing');
    this.stopLive();
    this.post({ type: 'stop', id: this.id });
  }

  abort(): void {
    if (this.status === 'idle') return;
    this.post({ type: 'abort', id: this.id });
    this.release('cancelled');
    this.setStatus('idle');
  }

  private post(m: WorkerIn, transfer?: Transferable[]): void {
    this.worker.postMessage(m, transfer ?? []);
  }

  private async openMic(id: number): Promise<void> {
    const t0 = this.tapAt;
    let mic: MediaStream;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS });
    } catch (e) {
      const name = (e as DOMException)?.name ?? 'Error';
      log('mic', `Mic could not open after ${Math.round(performance.now() - t0)} ms: ${name} ${String((e as Error)?.message ?? '')}`);
      if (id !== this.id) return;
      this.setStatus('idle');
      this.post({ type: 'abort', id });
      const code: SpeechErrorCode = name === 'NotAllowedError' || name === 'SecurityError' ? 'blocked-permission'
        : name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError' ? 'no-microphone' : 'unknown';
      this.h.error?.(code);
      this.h.end?.();
      return;
    }
    if (id !== this.id || this.status !== 'opening') { mic.getTracks().forEach((t) => t.stop()); return; }
    this.mic = mic;
    this.openedAt = performance.now();
    const track = mic.getAudioTracks()[0];
    const st = (track?.getSettings?.() ?? {}) as MediaTrackSettings & { sampleRate?: number };
    log('mic', `Mic opened in ${Math.round(this.openedAt - t0)} ms (${track?.label || 'microphone'}, ${track?.readyState ?? '?'}${track?.muted ? ', muted' : ''}; mic ${st.sampleRate ?? '?'} Hz, echo ${String(st.echoCancellation ?? '?')}, noise ${String(st.noiseSuppression ?? '?')}, volume ${String(st.autoGainControl ?? '?')})`);
    if (track) {
      track.onmute = () => log('mic', 'Mic track muted by the iPad');
      track.onunmute = () => log('mic', 'Mic track unmuted');
      track.onended = () => log('mic', 'Mic track ended by the iPad');
    }

    // 1. A plain recording of the whole try. It doesn't go through the live sound path, so it
    //    stays correct even when that path runs at the wrong speed or drops sound.
    const type = pickRecorderType();
    this.chunks = [];
    this.recorder = null;
    this.recorderStopped = null;
    if (type !== null) {
      try {
        const rec = type ? new MediaRecorder(mic, { mimeType: type }) : new MediaRecorder(mic);
        this.recorderStopped = new Promise<void>((resolve) => {
          rec.onstop = () => resolve();
          rec.onerror = (ev) => { log('mic', `Recorder problem: ${String((ev as unknown as { error?: Error }).error?.message ?? 'unknown')}`); resolve(); };
        });
        rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) this.chunks.push(ev.data); };
        rec.start();
        this.recorder = rec;
      } catch (e) {
        log('mic', `Recorder could not start (${String(e)}): using the live sound only`);
      }
    } else {
      log('mic', 'This browser cannot record: using the live sound only');
    }

    // 2. The live sound path, for the words-so-far display and to notice when the student stops.
    //    v0.3.9.Test-2: made AFTER the mic is open. On iPad, a sound player made before the mic
    //    opens can keep running at the wrong speed once the mic switches the iPad into recording.
    let ac: AudioContext;
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ac = new Ctor();
      this.audio = ac;
      ac.onstatechange = () => log('mic', `Sound input is now "${ac.state}"`);
      if (ac.state !== 'running') {
        await Promise.race([ac.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 800))]);
      }
    } catch (e) {
      log('error', `Sound input could not start: ${String(e)}`);
      this.audio = null;
      // the recording still works: finish when the time is up
      this.armMax(id);
      this.beginOnce(id, 'no live sound');
      return;
    }
    if (id !== this.id || this.status !== 'opening') return;
    log('mic', `Sound input ${ac.state} at ${ac.sampleRate} Hz`);
    this.source = ac.createMediaStreamSource(mic);
    const onBlock = (data: Float32Array) => this.onBlock(id, ac.sampleRate, data);
    // v0.3.9.Test-2: an AudioWorklet collects the sound away from the page, so a busy page can't
    // drop the start of a word. Older iPads fall back to the ScriptProcessor.
    let node: AudioNode | null = null;
    try {
      node = await makeWorkletNode(ac, onBlock);
      this.path = 'worklet';
    } catch (e) {
      log('mic', `Sound collector (worklet) not available (${e instanceof Error ? e.message : String(e)}): using the older one`);
    }
    if (id !== this.id || this.status !== 'opening' || !this.source) { try { node?.disconnect(); } catch { /* ignore */ } return; }
    if (!node) {
      const proc = ac.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev) => onBlock(new Float32Array(ev.inputBuffer.getChannelData(0)));
      node = proc;
      this.path = 'script';
    }
    this.node = node;
    this.source.connect(node);
    node.connect(ac.destination);
    this.armMax(id);
    setTimeout(() => {
      if (id === this.id && !this.sawAudio && this.status === 'opening') {
        log('mic', `No sound from the mic 2 s after it opened (sound input "${ac.state}", ${this.zeroBuffers} silent blocks)`);
        // keep going on the recording alone
        this.beginOnce(id, 'no live sound after 2 s');
      }
    }, 2000);
  }

  /** One block of live sound (always a fresh copy, so it can be handed to the worker). */
  private onBlock(id: number, rate: number, data: Float32Array): void {
    if (id !== this.id || (this.status !== 'listening' && this.status !== 'opening')) return;
    let p = 0;
    for (let i = 0; i < data.length; i += 8) { const v = Math.abs(data[i]!); if (v > p) p = v; }
    // exact silence means the mic isn't really running yet: don't ask the student to speak
    if (p === 0 && !this.sawAudio) { this.zeroBuffers++; return; }
    if (p > this.peak) this.peak = p;
    this.onLevel?.(p);
    this.samplesSent += data.length;
    if (!this.firstSoundAt) this.firstSoundAt = performance.now();
    this.beginOnce(id, `${this.path === 'worklet' ? 'worklet' : 'script processor'}, ${this.zeroBuffers} silent blocks skipped`);
    if (this.engineName === 'moonshine' || this.engineName === 'vosk') this.checkTalking(id, rate, data);
    this.post({ type: 'audio', id, sampleRate: rate, samples: data }, [data.buffer]);
  }

  /**
   * Notices when the student has finished: loud blocks, then 0.9 s quieter than that. Used with
   * Moonshine, which can't tell us while it listens (the streaming model does it itself).
   * v0.3.9.Test-6: also with Vosk, after 1.5 s of quiet. Vosk ends a try by itself only when it
   * heard a lesson word; when it heard only an unclear sound it waits 5 s, which felt stuck.
   */
  private checkTalking(id: number, rate: number, data: Float32Array): void {
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i]! * data[i]!;
    const rms = Math.sqrt(sum / data.length);
    const v = this.vad;
    v.blocks++;
    if (v.blocks <= 3) v.floor = Math.min(v.floor, rms);
    const loud = rms > Math.max(0.004, v.floor * 3);
    const ms = (data.length / rate) * 1000;
    if (loud) {
      v.speechBlocks++;
      v.quietMs = 0;
      if (v.speechBlocks >= 2 && !v.spoke) { v.spoke = true; log('mic', `Talking heard (level ${(rms * 100).toFixed(1)}%, room ${(v.floor * 100).toFixed(2)}%)`); }
    } else if (v.spoke) {
      v.quietMs += ms;
      if (v.quietMs >= (this.engineName === 'vosk' ? 1500 : 900)) { log('mic', 'Student stopped talking'); this.stop(); }
    } else if (v.blocks * ms > 6000) {
      log('mic', 'Nothing loud heard for 6 s');
      this.stop();
    }
    void id;
  }

  private beginOnce(id: number, note: string): void {
    if (this.sawAudio || id !== this.id) return;
    this.sawAudio = true;
    this.setStatus('listening');
    log('mic', `Listening ${Math.round(performance.now() - this.tapAt)} ms after the tap (${note})`);
    this.h.begin?.();
  }

  private armMax(id: number): void {
    clearTimeout(this.maxTimer);
    this.maxTimer = setTimeout(() => { if (id === this.id) this.stop(); }, MAX_TRY_MS);
  }

  /** Stops the live sound path (the mic and the recording keep going until `release`). */
  private stopLive(): void {
    clearTimeout(this.maxTimer);
    if (this.node && !this.liveEndAt) this.liveEndAt = performance.now();
    const n = this.node;
    if (n) {
      if (n instanceof ScriptProcessorNode) n.onaudioprocess = null;
      else (n as AudioWorkletNode).port.onmessage = null;
      try { n.disconnect(); } catch { /* ignore */ }
    }
    if (this.source) { try { this.source.disconnect(); } catch { /* ignore */ } }
    this.node = null;
    this.source = null;
  }

  /** Closes everything for this try. */
  private release(why: string): void {
    this.stopLive();
    if (this.recorder && this.recorder.state !== 'inactive') { try { this.recorder.stop(); } catch { /* ignore */ } }
    this.recorder = null;
    if (this.mic) {
      const secs = (performance.now() - this.openedAt) / 1000;
      const rate = this.audio?.sampleRate ?? 48000;
      const liveSecs = this.firstSoundAt ? ((this.liveEndAt || performance.now()) - this.firstSoundAt) / 1000 : 0;
      const measured = liveSecs > 0.5 ? Math.round(this.samplesSent / liveSecs) : 0;
      const level = this.peak < 0.002 ? 'silent' : this.peak < 0.02 ? 'very quiet' : this.peak < 0.1 ? 'quiet' : 'good';
      log('mic', `Mic closed (${why}) after ${secs.toFixed(1)} s; live sound ${(this.samplesSent / rate).toFixed(1)} s` +
        (measured ? ` (arrived at about ${measured} Hz for ${rate} Hz${Math.abs(measured - rate) / rate > 0.1 ? ': WRONG SPEED OR GAPS' : ''})` : '') +
        `, loudest ${(this.peak * 100).toFixed(1)}% (${level}), collector ${this.path}`);
      this.mic.getTracks().forEach((t) => t.stop());
    }
    this.mic = null;
    this.openedAt = 0;
    const ac = this.audio;
    this.audio = null;
    if (ac && ac.state !== 'closed') void ac.close().catch(() => undefined);
  }

  /** The live path has finished: check the whole recording, then report. */
  private async finishTry(id: number, why: string): Promise<void> {
    this.setStatus('finishing');
    this.stopLive();
    const rec = this.recorder;
    const ac = this.audio;
    let recText: string | null = null;
    if (rec && this.recorderStopped) {
      try {
        if (rec.state !== 'inactive') rec.stop();
        await Promise.race([this.recorderStopped, new Promise((r) => setTimeout(r, 1500))]);
        const blob = new Blob(this.chunks, { type: rec.mimeType || 'audio/mp4' });
        const t0 = performance.now();
        const bytes = await blob.arrayBuffer();
        const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const decoder = ac && ac.state !== 'closed' ? ac : new Ctor();
        const buf = await decoder.decodeAudioData(bytes);
        if (decoder !== ac) void decoder.close().catch(() => undefined);
        const samples = new Float32Array(buf.getChannelData(0));
        if (id !== this.id) return;
        const r = await new Promise<{ text: string; ms: number; gain: number }>((resolve) => {
          this.fileWaiters.set(id, resolve);
          this.post({ type: 'file', id, sampleRate: buf.sampleRate, samples }, [samples.buffer]);
        });
        recText = r.text.toLowerCase();
        log('speech', `Recording: ${(blob.size / 1024).toFixed(0)} KB ${rec.mimeType || ''}, ${buf.duration.toFixed(1)} s at ${buf.sampleRate} Hz, checked in ${Math.round(performance.now() - t0)} ms (engine ${r.ms} ms)${r.gain !== 1 ? `, made ${r.gain}× louder` : ''}`);
      } catch (e) {
        log('speech', `Could not check the recording (${e instanceof Error ? e.message : String(e)}): using the live result`);
      }
    }
    if (id !== this.id) return;
    this.release(why);
    this.setStatus('idle');
    // v0.3.9.Test-2: both hearings are passed on (longer first), and the try counts if either
    // matches. The live one can miss sound on some iPads; the recording one can miss a start.
    const live = cleanText(this.liveText);
    const recorded = cleanText(recText ?? '');
    const alts = [...new Set([live, recorded].filter(Boolean))].sort((a, b) => b.length - a.length);
    // Vosk: an unknown sound just before the word ("um… pizza") counts like "uh" or "um" does in
    // the main app, which already accepts one filler word in front.
    for (const a of [...alts]) {
      const rest = a.startsWith(`${UNKNOWN_SOUND} `) ? a.slice(UNKNOWN_SOUND.length + 1) : '';
      if (!rest || rest.includes(UNKNOWN_SOUND)) continue;
      const v = `uh ${rest}`;
      if (!alts.includes(v)) alts.push(v);
    }
    log('speech', `Live heard "${this.liveText}" · recording heard ${recText === null ? '(no recording)' : `"${recText}"`} → using ${alts.length ? alts.map((a) => `"${a}"`).join(' or ') : 'nothing'}`);
    if (alts.length) this.h.final?.(alts);
    this.h.end?.();
  }

  private onWorker(m: WorkerOut): void {
    if (m.type === 'log') { log('speech', m.message); return; }
    if (m.type === 'failed') { log('error', `Speech engine: ${m.message}`); return; }
    if (m.type === 'ready') return;
    if (m.type === 'fileResult') { const w = this.fileWaiters.get(m.id); this.fileWaiters.delete(m.id); w?.(m); return; }
    if (m.id !== this.id || this.status === 'idle') return;
    const text = m.text.toLowerCase();
    if (m.type === 'partial') {
      this.liveText = text;
      if (text) this.h.interim?.(text);
      return;
    }
    // final from the live path: the student stopped talking, or the try was stopped
    this.liveText = text;
    void this.finishTry(m.id, m.why === 'endpoint' ? 'student stopped talking' : 'stopped');
  }
}

/* ------------------------------------------------------------ word boost list */

/**
 * The model reads words as pieces ("▁PI", "ZZA"). To boost the lesson's words it needs them
 * written in those pieces: this splits each word, longest known piece first.
 */
export function hotwordLines(words: string[], tokensTxt: string): string {
  const pieces = new Set(tokensTxt.split('\n').map((l) => l.split(' ')[0]).filter(Boolean) as string[]);
  const split = (w: string): string[] | null => {
    const out: string[] = [];
    let pos = 0;
    let first = true;
    while (pos < w.length) {
      let found = '';
      for (let k = w.length - pos; k > 0; k--) {
        const piece = (first ? '▁' : '') + w.slice(pos, pos + k);
        if (pieces.has(piece)) { found = piece; break; }
      }
      if (!found) {
        if (first && pieces.has('▁')) { out.push('▁'); first = false; continue; }
        return null;
      }
      out.push(found);
      pos += found.length - (first ? 1 : 0);
      first = false;
    }
    return out;
  };
  const lines: string[] = [];
  for (const phrase of words) {
    const ws = phrase.toUpperCase().replace(/[^A-Z' ]/g, ' ').split(/\s+/).filter(Boolean);
    const parts = ws.map(split);
    if (!ws.length || parts.some((p) => !p)) continue;
    lines.push(parts.flat().join(' '));
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ start-up */

export interface SherpaBoot { engine: SherpaEngine; worker: Worker }

/** Starts the worker with the model files and the lesson's words. Resolves when it can listen. */
export function bootSherpa(baseUrl: string, engineName: SherpaEngineName, files: Record<string, ArrayBuffer>, words: string[]): Promise<SherpaBoot> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./sherpaWorker.ts', import.meta.url), { type: 'classic' });
    let hotwords = '';
    if (engineName === 'zipformer') {
      const tokens = new TextDecoder().decode(files['tokens.txt']!);
      hotwords = hotwordLines(words, tokens);
      log('speech', `Boosting ${hotwords.split('\n').filter(Boolean).length} of ${words.length} lesson words`);
    }
    const engine = new SherpaEngine(worker as unknown as EngineBackend, engineName);
    const onMsg = (e: MessageEvent<WorkerOut>) => {
      if (e.data.type === 'ready') {
        worker.removeEventListener('message', onMsg);
        log('speech', `Speech engine (${engineName}) ready in ${(e.data.ms / 1000).toFixed(1)} s (memory ${e.data.heapMb} MB)`);
        resolve({ engine, worker });
      } else if (e.data.type === 'failed') {
        worker.removeEventListener('message', onMsg);
        reject(new Error(e.data.message));
      }
    };
    worker.addEventListener('message', onMsg);
    worker.onerror = (e) => { log('error', `Speech worker: ${e.message}`); reject(new Error(e.message || 'worker failed')); };
    const transfer = Object.values(files).filter((b) => b !== files['tokens.txt']);
    const msg: WorkerIn = { type: 'init', engine: engineName, baseUrl, files, hotwords };
    worker.postMessage(msg, transfer);
  });
}
