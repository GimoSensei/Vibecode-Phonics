/**
 * v0.3.9.Test-4: Vosk (Kaldi) as a third engine, through the vosk-browser library.
 *
 * It speaks the same messages as the sherpa-onnx worker (start, audio, stop, abort, file), so
 * SherpaEngine's mic, recording and on-screen cue work unchanged. Vosk is told the lesson's
 * words plus "[unk]" (anything else), so it picks one of the lesson's words or says
 * "not a lesson word".
 *
 * vosk-browser saves the unpacked model in the iPad's IndexedDB (database "/vosk") after the
 * first download, so later visits start without downloading it again.
 */
import type { Model, KaldiRecognizer } from 'vosk-browser/dist/model';
import type { WorkerIn, WorkerOut } from './sherpaWorker';
import { UNKNOWN_SOUND as UNKNOWN } from './sherpaEngine';

type Listener = (e: MessageEvent<WorkerOut>) => void;


// "[unk] [unk]" (several unknown sounds in a row) reads as one "not a lesson word"
const tidy = (t: string) =>
  t.replace(/\[unk\](\s+\[unk\])*/g, '[unk]').replace(/\[unk\]/g, UNKNOWN).replace(/\s+/g, ' ').trim();

export class VoskBackend {
  private listeners = new Set<Listener>();
  private live: KaldiRecognizer | null = null;
  private liveId = 0;
  private liveText = '';
  private stopWanted = 0;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(private readonly model: Model, private readonly grammar: string) {}

  /** Stops Vosk's background worker (it lets go of the saved copy, so it can be deleted). */
  close(): void {
    try { this.model.terminate(); } catch { /* ignore */ }
  }

  /** Loads vosk-browser and the model (downloaded once, then read from the iPad). */
  static async create(modelUrl: string, words: string[]): Promise<VoskBackend> {
    const Vosk = await import('vosk-browser');
    const model = await Vosk.createModel(modelUrl, -1);
    const grammar = JSON.stringify([...new Set(words.map((w) => w.toLowerCase().trim()))].concat('[unk]'));
    return new VoskBackend(model, grammar);
  }

  addEventListener(_type: 'message', fn: Listener): void { this.listeners.add(fn); }
  removeEventListener(_type: 'message', fn: Listener): void { this.listeners.delete(fn); }

  private emit(m: WorkerOut): void {
    const e = { data: m } as MessageEvent<WorkerOut>;
    this.listeners.forEach((f) => f(e));
  }

  private newRecognizer(rate: number): KaldiRecognizer {
    return new this.model.KaldiRecognizer(rate, this.grammar);
  }

  private dropLive(): void {
    clearTimeout(this.stopTimer);
    if (this.live) { try { this.live.remove(); } catch { /* ignore */ } }
    this.live = null;
  }

  private finishLive(id: number, text: string, why: 'endpoint' | 'stop'): void {
    if (id !== this.liveId || !this.live) return;
    this.dropLive();
    this.stopWanted = 0;
    this.emit({ type: 'final', id, text, why });
  }

  postMessage(m: WorkerIn): void {
    switch (m.type) {
      case 'init': return;
      case 'start':
        this.dropLive();
        this.liveId = m.id;
        this.liveText = '';
        this.stopWanted = 0;
        return;
      case 'audio': {
        if (m.id !== this.liveId) return;
        if (!this.live) {
          const id = m.id;
          const rec = this.newRecognizer(m.sampleRate);
          rec.on('partialresult', (msg) => {
            if (id !== this.liveId || rec !== this.live) return;
            const t = tidy((msg as { result: { partial: string } }).result.partial ?? '');
            if (t && t !== this.liveText) { this.liveText = t; this.emit({ type: 'partial', id, text: t }); }
          });
          rec.on('result', (msg) => {
            if (id !== this.liveId || rec !== this.live) return;
            const t = tidy((msg as { result: { text: string } }).result.text ?? '');
            // the student paused before speaking: keep listening, unless the try was stopped
            if (!t && !this.stopWanted) return;
            this.finishLive(id, t || this.liveText, this.stopWanted ? 'stop' : 'endpoint');
          });
          this.live = rec;
          // a moment of silence first, like the other engines
          rec.acceptWaveformFloat(new Float32Array(Math.round(m.sampleRate * 0.3)), m.sampleRate);
        }
        this.live.acceptWaveformFloat(m.samples, m.sampleRate);
        return;
      }
      case 'stop': {
        if (m.id !== this.liveId) return;
        if (!this.live) { this.emit({ type: 'final', id: m.id, text: '', why: 'stop' }); return; }
        this.stopWanted = m.id;
        this.live.retrieveFinalResult();
        const id = m.id;
        // safety net: if Vosk doesn't answer, use what it heard so far
        this.stopTimer = setTimeout(() => this.finishLive(id, this.liveText, 'stop'), 2000);
        return;
      }
      case 'abort':
        if (m.id === this.liveId) this.dropLive();
        return;
      case 'file':
        void this.checkRecording(m.id, m.sampleRate, m.samples);
        return;
    }
  }

  /** Checks the whole recording with a fresh recogniser; every result is collected. */
  private async checkRecording(id: number, rate: number, samples: Float32Array): Promise<void> {
    const t0 = performance.now();
    const rec = this.newRecognizer(rate);
    const texts: string[] = [];
    const text = await new Promise<string>((resolve) => {
      let settle: ReturnType<typeof setTimeout> | undefined;
      const done = () => resolve(tidy(texts.join(' ')));
      const hardStop = setTimeout(done, 5000);
      rec.on('result', (msg) => {
        const t = ((msg as { result: { text: string } }).result.text ?? '').trim();
        if (t) texts.push(t);
        // the last result follows retrieveFinalResult; wait briefly in case more are queued
        clearTimeout(settle);
        settle = setTimeout(() => { clearTimeout(hardStop); done(); }, 300);
      });
      rec.acceptWaveformFloat(new Float32Array(Math.round(rate * 0.3)), rate);
      for (let i = 0; i < samples.length; i += rate) rec.acceptWaveformFloat(samples.slice(i, Math.min(i + rate, samples.length)), rate);
      rec.acceptWaveformFloat(new Float32Array(Math.round(rate * 0.5)), rate);
      rec.retrieveFinalResult();
    });
    try { rec.remove(); } catch { /* ignore */ }
    this.emit({ type: 'fileResult', id, text, ms: Math.round(performance.now() - t0), gain: 1 });
  }
}

/** True when vosk-browser has already saved a model on this device. */
export async function voskIsSaved(): Promise<boolean> {
  try {
    const dbs = await (indexedDB as IDBFactory & { databases?: () => Promise<{ name?: string }[]> }).databases?.();
    return !!dbs?.some((d) => d.name === '/vosk');
  } catch { return false; }
}

