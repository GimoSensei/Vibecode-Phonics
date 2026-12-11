/**
 * v0.3.9.Test: a speech engine that runs on the iPad itself (sherpa-onnx), in place of Safari's
 * speech service. It implements the same SpeechEngine interface as WebSpeechEngine, so the
 * existing listening logic (ListenAttempt) and scoring are used unchanged.
 *
 * Each try: open the microphone, stream the sound to the background worker, get text back,
 * close the microphone. Everything is logged so mic problems can be compared with v0.3.9.
 */
import type { EngineHandlers, SpeechEngine, SpeechErrorCode, StartOptions } from './types';
import type { WorkerIn, WorkerOut } from './sherpaWorker';
import { log } from '../app/log';

type Status = 'idle' | 'opening' | 'listening' | 'finishing';

export class SherpaEngine implements SpeechEngine {
  readonly kind = 'sherpa' as const;
  readonly available = true;
  private h: EngineHandlers = {};
  private id = 0;
  private status: Status = 'idle';
  private audio: AudioContext | null = null;
  private mic: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private proc: ScriptProcessorNode | null = null;
  private openedAt = 0;
  private peak = 0;
  private samplesSent = 0;
  private sawAudio = false;

  constructor(private readonly worker: Worker) {
    worker.addEventListener('message', (e: MessageEvent<WorkerOut>) => this.onWorker(e.data));
  }

  setHandlers(h: EngineHandlers): void { this.h = h; }

  start(_opts: StartOptions): void {
    if (this.status !== 'idle') this.closeMic('restarted');
    const id = ++this.id;
    this.status = 'opening';
    this.peak = 0;
    this.samplesSent = 0;
    this.sawAudio = false;
    // the sound player must be created or woken inside the tap, before any waiting
    this.wakeAudio();
    this.post({ type: 'start', id });
    void this.openMic(id);
  }

  stop(): void {
    if (this.status === 'idle') return;
    this.status = 'finishing';
    this.closeMic('stopped by tap');
    this.post({ type: 'stop', id: this.id });
  }

  abort(): void {
    if (this.status === 'idle') return;
    this.post({ type: 'abort', id: this.id });
    this.closeMic('cancelled');
    this.status = 'idle';
  }

  private post(m: WorkerIn, transfer?: Transferable[]): void {
    this.worker.postMessage(m, transfer ?? []);
  }

  private wakeAudio(): void {
    try {
      if (!this.audio || this.audio.state === 'closed') {
        const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        this.audio = new Ctor();
        log('mic', `Sound input created (${this.audio.sampleRate} Hz)`);
        this.audio.onstatechange = () => log('mic', `Sound input is now "${this.audio?.state}"`);
      }
      if (this.audio.state !== 'running') void this.audio.resume().catch((e) => log('mic', `Sound input could not wake: ${String(e)}`));
    } catch (e) {
      log('error', `Sound input could not start: ${String(e)}`);
    }
  }

  private async openMic(id: number): Promise<void> {
    const t0 = performance.now();
    let mic: MediaStream;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      const name = (e as DOMException)?.name ?? 'Error';
      log('mic', `Mic could not open after ${Math.round(performance.now() - t0)} ms: ${name} ${String((e as Error)?.message ?? '')}`);
      if (id !== this.id) return;
      this.status = 'idle';
      this.post({ type: 'abort', id });
      const code: SpeechErrorCode = name === 'NotAllowedError' || name === 'SecurityError' ? 'blocked-permission'
        : name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError' ? 'no-microphone' : 'unknown';
      this.h.error?.(code);
      this.h.end?.();
      return;
    }
    if (id !== this.id || this.status !== 'opening') { mic.getTracks().forEach((t) => t.stop()); return; }
    const track = mic.getAudioTracks()[0];
    const ms = Math.round(performance.now() - t0);
    log('mic', `Mic opened in ${ms} ms (${track?.label || 'microphone'}, ${track?.readyState ?? '?'}${track?.muted ? ', muted' : ''})`);
    if (track) {
      track.onmute = () => log('mic', 'Mic track muted by the iPad');
      track.onunmute = () => log('mic', 'Mic track unmuted');
      track.onended = () => log('mic', 'Mic track ended by the iPad');
    }
    const ac = this.audio;
    if (!ac) { this.h.error?.('unknown'); this.h.end?.(); return; }
    if (ac.state !== 'running') {
      try { await ac.resume(); } catch { /* logged by onstatechange */ }
    }
    this.mic = mic;
    this.openedAt = performance.now();
    this.source = ac.createMediaStreamSource(mic);
    // ScriptProcessor is old but works on every iPad Safari version we support
    this.proc = ac.createScriptProcessor(4096, 1, 1);
    this.proc.onaudioprocess = (ev) => {
      if (id !== this.id || this.status !== 'listening' && this.status !== 'opening') return;
      const data = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(data);
      for (let i = 0; i < copy.length; i += 16) { const v = Math.abs(copy[i]!); if (v > this.peak) this.peak = v; }
      this.samplesSent += copy.length;
      if (!this.sawAudio) {
        this.sawAudio = true;
        this.status = 'listening';
        log('mic', `Sound arriving ${Math.round(performance.now() - t0)} ms after the tap (sound input ${ac.state})`);
        this.h.begin?.();
      }
      this.post({ type: 'audio', id, sampleRate: ac.sampleRate, samples: copy }, [copy.buffer]);
    };
    this.source.connect(this.proc);
    this.proc.connect(ac.destination);
    // no sound at all after 2 s: the mic is open but silent (the problem we are looking for)
    setTimeout(() => {
      if (id === this.id && !this.sawAudio && this.status === 'opening') {
        log('mic', `No sound from the mic 2 s after it opened (sound input "${ac.state}")`);
      }
    }, 2000);
  }

  private closeMic(why: string): void {
    const secs = this.openedAt ? ((performance.now() - this.openedAt) / 1000).toFixed(1) : '0';
    if (this.proc) { this.proc.onaudioprocess = null; try { this.proc.disconnect(); } catch { /* ignore */ } }
    if (this.source) { try { this.source.disconnect(); } catch { /* ignore */ } }
    if (this.mic) {
      this.mic.getTracks().forEach((t) => t.stop());
      const rate = this.audio?.sampleRate ?? 48000;
      const level = this.peak < 0.002 ? 'silent' : this.peak < 0.02 ? 'very quiet' : this.peak < 0.1 ? 'quiet' : 'good';
      log('mic', `Mic closed (${why}) after ${secs} s, ${(this.samplesSent / rate).toFixed(1)} s of sound, loudest ${(this.peak * 100).toFixed(1)}% (${level})`);
    }
    this.proc = null;
    this.source = null;
    this.mic = null;
    this.openedAt = 0;
  }

  private onWorker(m: WorkerOut): void {
    if (m.type === 'log') { log('speech', m.message); return; }
    if (m.type === 'failed') { log('error', `Speech engine: ${m.message}`); return; }
    if (m.type === 'ready') return;
    if (m.id !== this.id || this.status === 'idle') return;
    const text = m.text.toLowerCase();
    if (m.type === 'partial') {
      if (text) this.h.interim?.(text);
      return;
    }
    // final
    if (this.status !== 'finishing') this.closeMic(m.why === 'endpoint' ? 'student stopped talking' : 'stopped');
    this.status = 'idle';
    if (text) this.h.final?.([text]);
    this.h.end?.();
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
export function bootSherpa(baseUrl: string, files: Record<string, ArrayBuffer>, words: string[]): Promise<SherpaBoot> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./sherpaWorker.ts', import.meta.url), { type: 'classic' });
    const tokens = new TextDecoder().decode(files['tokens.txt']!);
    const hotwords = hotwordLines(words, tokens);
    log('speech', `Boosting ${hotwords.split('\n').filter(Boolean).length} of ${words.length} lesson words`);
    const engine = new SherpaEngine(worker);
    const onMsg = (e: MessageEvent<WorkerOut>) => {
      if (e.data.type === 'ready') {
        worker.removeEventListener('message', onMsg);
        log('speech', `Speech engine ready in ${(e.data.ms / 1000).toFixed(1)} s (memory ${e.data.heapMb} MB)`);
        resolve({ engine, worker });
      } else if (e.data.type === 'failed') {
        worker.removeEventListener('message', onMsg);
        reject(new Error(e.data.message));
      }
    };
    worker.addEventListener('message', onMsg);
    worker.onerror = (e) => { log('error', `Speech worker: ${e.message}`); reject(new Error(e.message || 'worker failed')); };
    const transfer = Object.values(files).filter((b) => b !== files['tokens.txt']);
    const msg: WorkerIn = { type: 'init', baseUrl, files, hotwords };
    worker.postMessage(msg, transfer);
  });
}
