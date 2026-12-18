/**
 * v0.3.9.Test-4: Vosk (Kaldi) as a third engine, through the vosk-browser library.
 *
 * It speaks the same messages as the sherpa-onnx worker (start, audio, stop, abort, file), so
 * SherpaEngine's mic, recording and on-screen cue work unchanged. Vosk is told the lesson's
 * words plus "[unk]" (anything else), so it picks one of the lesson's words or says
 * "not a lesson word".
 *
 * v0.3.9.Test-5: vosk-browser kept the unpacked model in IndexedDB, which never answered on the
 * iPad, so the engine waited forever. It now uses a patched copy (scripts/patch-vosk.mjs) that
 * unpacks the model in memory and reads the archive from Cache Storage, where the page saves it
 * first (like the other engines). Every loading step is logged, and loading gives up after
 * 2 minutes with a message instead of waiting forever.
 *
 * v0.3.9.Test-6 (kinder marking, see voskJudge.ts): an unclear sound before the word no longer
 * ends the try, the lesson's tolerated forms ("noodle") are in Vosk's word list, and an unclear
 * recording is heard a second time without "[unk]" to find the closest lesson word.
 */
import type { Model, KaldiRecognizer } from 'vosk-browser/dist/model';
import type { WorkerIn, WorkerOut } from './sherpaWorker';
import { UNKNOWN_SOUND as UNKNOWN } from './sherpaEngine';
import { talkingPart } from './talkingPart';

type Listener = (e: MessageEvent<WorkerOut>) => void;

const LOAD_LIMIT_MS = 120_000;
/** After an unclear sound, how long to keep listening for the word. */
const GRACE_MS = 1500;

/** Ends Vosk's worker for sure (model.terminate() only asks it to stop, and a stuck worker can't). */
function stopWorker(model: Model): void {
  const worker = (model as unknown as { worker?: Worker }).worker;
  try { if (worker) worker.terminate(); else model.terminate(); } catch { /* ignore */ }
}


// "[unk] [unk]" (several unknown sounds in a row) reads as one "not a lesson word"
const tidy = (t: string) =>
  t.replace(/\[unk\](\s+\[unk\])*/g, '[unk]').replace(/\[unk\]/g, UNKNOWN).replace(/\s+/g, ' ').trim();

export class VoskBackend {
  private listeners = new Set<Listener>();
  private live: KaldiRecognizer | null = null;
  private liveId = 0;
  private liveText = '';
  /** v0.3.9.Test-6: unclear sounds heard so far in this try (Vosk's "[unk]" results) */
  private liveParts: string[] = [];
  /** the newest partial hearing (raw), used if Vosk gives no final one */
  private livePartial = '';
  private stopWanted = 0;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;

  /** Kind marking: when the recording sounds unclear, also find the closest lesson word. */
  findClosest = true;
  /** The closest lesson word for the last try, or null (kind marking reads it). */
  lastClosest: string | null = null;

  /** words that are part of a lesson phrase of two or more words ("fish" in "grilled fish") */
  private readonly phraseWords: Set<string>;

  private constructor(private readonly model: Model, private readonly grammar: string, private readonly closestGrammar: string) {
    const list = JSON.parse(closestGrammar) as string[];
    this.phraseWords = new Set(list.filter((w) => w.includes(' ')).flatMap((w) => w.split(/\s+/)));
  }

  /**
   * True when the closest lesson word could change the mark: Vosk heard nothing, or only unclear
   * sounds and words from lesson phrases. If it heard a whole lesson word ("[unk] pizza"), the
   * mark is already settled.
   */
  private wantsClosest(raw: string): boolean {
    if (!this.findClosest) return false;
    const words = raw.split(/\s+/).filter(Boolean);
    return !words.length || (words.includes('[unk]') && words.every((w) => w === '[unk]' || this.phraseWords.has(w)));
  }

  /** Stops Vosk's background worker. */
  close(): void { stopWorker(this.model); }

  /**
   * Starts Vosk's worker and loads the model. `onStep` gets each step the worker reports.
   * The model archive should already be in Cache Storage (see saveArchive in modelStore).
   */
  static async create(modelUrl: string, words: string[], rivals: string[], onStep: (step: string) => void): Promise<VoskBackend> {
    const Vosk = await import('../vendor/vosk-browser-baro.js');
    onStep('Vosk library loaded; starting its worker');
    const model = new Vosk.Model(modelUrl, -1);
    const on = model.on.bind(model) as unknown as (event: string, fn: (m: Record<string, unknown>) => void) => void;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Vosk did not finish loading within 2 minutes')), LOAD_LIMIT_MS);
        on('baro-log', (m) => onStep(String(m.message)));
        on('load', (m) => { clearTimeout(timer); if (m.result) resolve(); else reject(new Error('Vosk could not load the model')); });
        on('error', (m) => { clearTimeout(timer); reject(new Error(`Vosk could not unpack or load the model${m.error ? ` (${String(m.error)})` : ''}`)); });
      });
    } catch (e) {
      stopWorker(model);
      throw e;
    }
    // v0.3.9.Test-7: the look-alike words ("lice" for "rice") are in both lists, so Vosk has to
    // choose between them instead of hearing "lice" as the only word that is close
    const list = [...new Set([...words, ...rivals].map((w) => w.toLowerCase().trim()).filter(Boolean))];
    return new VoskBackend(model, JSON.stringify([...list, '[unk]']), JSON.stringify(list));
  }

  addEventListener(_type: 'message', fn: Listener): void { this.listeners.add(fn); }
  removeEventListener(_type: 'message', fn: Listener): void { this.listeners.delete(fn); }

  private emit(m: WorkerOut): void {
    const e = { data: m } as MessageEvent<WorkerOut>;
    this.listeners.forEach((f) => f(e));
  }

  private say(message: string): void { this.emit({ type: 'log', message }); }

  private newRecognizer(rate: number, grammar = this.grammar): KaldiRecognizer {
    return new this.model.KaldiRecognizer(rate, grammar);
  }

  private dropLive(): void {
    clearTimeout(this.stopTimer);
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    if (this.live) { try { this.live.remove(); } catch { /* ignore */ } }
    this.live = null;
  }

  private finishLive(id: number, text: string, why: 'endpoint' | 'stop'): void {
    if (id !== this.liveId || !this.live) return;
    this.dropLive();
    this.stopWanted = 0;
    this.emit({ type: 'final', id, text: tidy([...this.liveParts, text].join(' ')), why });
  }

  postMessage(m: WorkerIn): void {
    switch (m.type) {
      case 'init': return;
      case 'start':
        this.dropLive();
        this.liveId = m.id;
        this.liveText = '';
        this.liveParts = [];
        this.livePartial = '';
        this.stopWanted = 0;
        this.lastClosest = null;
        return;
      case 'audio': {
        if (m.id !== this.liveId) return;
        if (!this.live) {
          const id = m.id;
          const rec = this.newRecognizer(m.sampleRate);
          rec.on('partialresult', (msg) => {
            if (id !== this.liveId || rec !== this.live) return;
            const raw = ((msg as { result: { partial: string } }).result.partial ?? '').trim();
            // still talking: don't stop yet
            if (raw && this.graceTimer !== undefined) { clearTimeout(this.graceTimer); this.graceTimer = undefined; this.say(`Vosk: more sound ("${raw}"): still listening`); }
            this.livePartial = raw;
            const t = tidy([...this.liveParts, raw].join(' '));
            if (t && t !== this.liveText) { this.liveText = t; this.emit({ type: 'partial', id, text: t }); }
          });
          rec.on('result', (msg) => {
            if (id !== this.liveId || rec !== this.live) return;
            const raw = ((msg as { result: { text: string } }).result.text ?? '').trim();
            const why = this.stopWanted ? 'stop' : 'endpoint';
            if (this.stopWanted) { this.finishLive(id, raw || this.livePartial, why); return; }
            // the student paused before speaking: keep listening
            if (!raw) return;
            // v0.3.9.Test-6: only unclear sounds ("eto…", a cough, a noise): keep listening a little
            // longer for the word, instead of ending the try (Test-5 ended it here and marked it wrong)
            if (raw.split(/\s+/).every((w) => w === '[unk]')) {
              this.liveParts.push(raw);
              this.livePartial = '';
              this.say(`Vosk: heard only an unclear sound; listening ${GRACE_MS / 1000} s more for the word`);
              clearTimeout(this.graceTimer);
              this.graceTimer = setTimeout(() => { this.graceTimer = undefined; this.finishLive(id, '', 'endpoint'); }, GRACE_MS);
              return;
            }
            this.finishLive(id, raw, why);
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
        if (!this.live) { this.emit({ type: 'final', id: m.id, text: tidy(this.liveParts.join(' ')), why: 'stop' }); return; }
        clearTimeout(this.graceTimer);
        this.stopWanted = m.id;
        this.live.retrieveFinalResult();
        const id = m.id;
        // safety net: if Vosk doesn't answer, use what it heard so far
        this.stopTimer = setTimeout(() => this.finishLive(id, this.livePartial, 'stop'), 2000);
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

  /** Runs a whole recording through a fresh recogniser and returns everything it heard (raw). */
  private hear(rate: number, samples: Float32Array, grammar: string): Promise<string> {
    const rec = this.newRecognizer(rate, grammar);
    const texts: string[] = [];
    return new Promise<string>((resolve) => {
      let settle: ReturnType<typeof setTimeout> | undefined;
      const done = () => { try { rec.remove(); } catch { /* ignore */ } resolve(texts.join(' ').trim()); };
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
  }

  /**
   * Checks the whole recording. With kind marking, when the result is unclear ("[unk]" or nothing),
   * the recording is heard again without "[unk]", so Vosk has to pick the closest lesson word.
   */
  private async checkRecording(id: number, rate: number, samples: Float32Array): Promise<void> {
    const t0 = performance.now();
    const raw = await this.hear(rate, samples, this.grammar);
    if (this.wantsClosest(raw)) {
      const t1 = performance.now();
      // only the talking part: without "[unk]", Vosk turns room noise into lesson words too
      const closest = await this.hear(rate, talkingPart(samples, rate), this.closestGrammar);
      if (id === this.liveId) this.lastClosest = closest;
      this.say(`Vosk: recording unclear ("${tidy(raw)}"); closest lesson word: "${closest || 'none'}" (${Math.round(performance.now() - t1)} ms)`);
    }
    this.emit({ type: 'fileResult', id, text: tidy(raw), ms: Math.round(performance.now() - t0), gain: 1 });
  }
}
