/**
 * v0.3.9.Test: a one-page test site for the on-device speech engine (sherpa-onnx).
 * Only the grade 5 lesson 食べ物 (Food) and the Logs, plus a reset button, so the
 * microphone can be tested again and again on the school iPads.
 *
 * Reused unchanged from Baro v0.3.9: ListenAttempt (when to score), scoreWord + lexicon
 * (marking), the log store. New: SherpaEngine in place of Safari's speech service.
 */
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import lesson from 'virtual:test-lesson';
import { ListenAttempt, type AttemptOutcome } from '../speech/attempt';
import type { TimingProfile } from '../speech/profiles';
import { scoreWord } from '../core/score';
import { lexicon } from '../app/reference';
import { clearLog, formatLine, installErrorLogging, log, logStore, logText, flushLog } from '../app/log';
import { useStore, createStore } from '../state/createStore';
import { stripRuby } from '../i18n/furigana';
import { bootSherpa, SherpaEngine } from '../speech/sherpaEngine';
import { VoskBackend } from '../speech/voskBackend';
import { judgeVosk, type Judged, type Marking } from '../speech/voskJudge';
import type { EngineName } from '../speech/sherpaWorker';
import { archiveIsSaved, deleteSavedModel, forgetSaved, loadModelFiles, logStorage, modelIsSaved, saveArchive, VOSK_ARCHIVE_BYTES, type Progress } from '../speech/modelStore';
import './speechTest.css';

const VERSION = 'v0.3.9.Test-7';
const PROGRESS_KEY = 'baro.speechtest.progress';

interface Word { word: string; jp: string; tolerances?: string[]; art?: string }
/** rivals: v0.3.9.Test-7, look-alike words for each lesson word ("rice": ["lice"]) */
interface Lesson { id: string; phonics: string; title: string; words: Word[]; rivals: Record<string, string[]> }
const LESSON = lesson as Lesson;

/**
 * The engine finishes each try itself (when the student stops talking, or after 8 s) and then
 * checks the whole recording, so the page's own limit is only a safety net.
 */
const PROFILE: TimingProfile = {
  name: 'chromium', wordStableMs: null, sentenceQuietAllHeardMs: 1000, sentenceQuietMs: 2600,
  quietOnFinalOnly: true, wordLimitMs: 20_000, sentenceLimitMs: 30_000,
};

const ENGINE_BASE = new URL('./sherpa/', document.baseURI).href;

/**
 * v0.3.9.Test-2: which speech model to test. ?engine=moonshine picks Moonshine (made for short
 * clips, 136 MB); otherwise the small streaming model (56 MB). The page has buttons to switch.
 */
const ENGINES: EngineName[] = ['zipformer', 'moonshine', 'vosk'];
const asked = new URLSearchParams(location.search).get('engine');
const ENGINE: EngineName = asked === 'moonshine' || asked === 'vosk' ? asked : 'zipformer';
const ENGINE_LABEL: Record<EngineName, string> = { zipformer: 'Standard (56 MB)', moonshine: 'Moonshine (136 MB)', vosk: 'Vosk (47 MB)' };
/** v0.3.9.Test-4: Vosk's model, packed as vosk-browser expects (unchanged vosk-model-small-en-us-0.15) */
const VOSK_MODEL_URL = new URL('./vosk/vosk-model-small-en-us-0.15.tar.gz', document.baseURI).href;

/** v0.3.9.Test-6: how Vosk's hearing is marked. Kind is the default; ?marking=strict is Test-5's marking. */
const MARKING: Marking = new URLSearchParams(location.search).get('marking') === 'strict' ? 'strict' : 'kind';
const MARKING_LABEL: Record<Marking, string> = { kind: 'やさしい Kind', strict: 'きびしい Strict' };

function markingUrl(m: Marking): string {
  const u = new URL(location.href);
  if (m === 'kind') u.searchParams.delete('marking'); else u.searchParams.set('marking', m);
  return u.href;
}

function engineUrl(e: EngineName): string {
  const u = new URL(location.href);
  if (e === 'zipformer') u.searchParams.delete('engine'); else u.searchParams.set('engine', e);
  return u.href;
}

/* ------------------------------------------------------------------ state */

interface Result { pass: boolean; heard: string; tries: number }
type Results = Record<string, Result>;

function loadResults(): Results {
  try { return JSON.parse(localStorage.getItem(PROGRESS_KEY) ?? '{}') as Results; } catch { return {}; }
}
function saveResults(r: Results): void {
  try { localStorage.setItem(PROGRESS_KEY, JSON.stringify(r)); } catch { /* storage blocked */ }
}

type EngineState =
  | { kind: 'checking' }
  | { kind: 'loading'; progress: Progress | null; step: string }
  | { kind: 'ready'; fromDevice: boolean }
  | { kind: 'failed'; message: string };

const engineStore = createStore<{ s: EngineState }>({ s: { kind: 'checking' } });
let engine: SherpaEngine | null = null;
let voskBackend: VoskBackend | null = null;

/** v0.3.9.Test-7: every look-alike word for this lesson (lice, flies, bled, ...) */
const RIVALS = [...new Set(Object.values(LESSON.rivals ?? {}).flat())];

async function startVosk(): Promise<void> {
  // v0.3.9.Test-5: the model archive is saved in Cache Storage like the other engines (Test-4
  // relied on IndexedDB, which never answered on the iPad and left the page on "checking").
  const saved = await archiveIsSaved(VOSK_MODEL_URL);
  log('app', saved ? 'Vosk model found on this iPad' : 'Vosk model not on this iPad yet: downloading (about 41 MB)');
  let last = 0;
  await saveArchive(VOSK_MODEL_URL, VOSK_ARCHIVE_BYTES, (p) => {
    const now = performance.now();
    if (now - last < 150 && p.loaded < p.total) return;
    last = now;
    engineStore.set({ s: { kind: 'loading', progress: p, step: p.fromDevice ? 'Reading from this iPad…' : 'Downloading…' } });
  });
  engineStore.set({ s: { kind: 'loading', progress: null, step: 'Loading the Vosk program (5.6 MB)…' } });
  const t0 = performance.now();
  let backend: VoskBackend;
  try {
    // the lesson's words and their tolerated forms ("noodle" for "Noodles"), so Vosk can hear them
    backend = await VoskBackend.create(VOSK_MODEL_URL, LESSON.words.flatMap((w) => [w.word, ...(w.tolerances ?? [])]), RIVALS, (step) => {
      log('speech', `Vosk: ${step} (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
      engineStore.set({ s: { kind: 'loading', progress: null, step: `${step}…` } });
    });
  } catch (e) {
    // the saved copy may be damaged: remove it, so "Try again" downloads a fresh one
    await forgetSaved(VOSK_MODEL_URL);
    log('app', 'Removed the saved Vosk model; trying again will download it fresh');
    throw e;
  }
  voskBackend = backend;
  backend.findClosest = MARKING === 'kind';
  log('app', `Vosk also listens for ${RIVALS.length} look-alike words, so they can't pass: ${Object.entries(LESSON.rivals ?? {}).map(([w, r]) => `${w} → ${r.join('/')}`).join(', ')}`);
  log('app', `Marking: ${MARKING_LABEL[MARKING]}`);
  log('speech', `Speech engine (vosk) ready in ${((performance.now() - t0) / 1000).toFixed(1)} s, listening only for the ${LESSON.words.length} lesson words`);
  engine = new SherpaEngine(backend, 'vosk');
  engineStore.set({ s: { kind: 'ready', fromDevice: saved } });
  void logStorage();
}

async function startEngine(): Promise<void> {
  engineStore.set({ s: { kind: 'loading', progress: null, step: 'Checking this iPad for a saved copy…' } });
  try {
    log('app', `Engine: ${ENGINE_LABEL[ENGINE]}`);
    if (ENGINE === 'vosk') { await startVosk(); return; }
    const saved = await modelIsSaved(ENGINE_BASE, ENGINE);
    log('app', saved ? 'Speech engine files found on this iPad' : 'Speech engine files not on this iPad yet: downloading');
    let last = 0;
    const files = await loadModelFiles(ENGINE_BASE, ENGINE, (p) => {
      const now = performance.now();
      if (now - last < 150 && p.loaded < p.total) return;
      last = now;
      engineStore.set({ s: { kind: 'loading', progress: p, step: p.fromDevice ? 'Reading from this iPad…' : 'Downloading…' } });
    });
    engineStore.set({ s: { kind: 'loading', progress: null, step: 'Starting the speech engine…' } });
    // ?boost=0 in the address turns off the lesson-word boost, to compare with and without it
    const boost = new URLSearchParams(location.search).get('boost') !== '0';
    if (!boost) log('speech', 'Lesson-word boost is OFF (?boost=0)');
    const boot = await bootSherpa(ENGINE_BASE, ENGINE, files, boost ? LESSON.words.map((w) => w.word) : []);
    engine = boot.engine;
    engineStore.set({ s: { kind: 'ready', fromDevice: saved } });
    void logStorage();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log('error', `Speech engine could not start: ${message}`);
    engineStore.set({ s: { kind: 'failed', message } });
  }
}

/* --------------------------------------------------------------- header */

function diagnosticHeader(): string[] {
  const ua = navigator.userAgent;
  return [
    `芭露Phonics ${VERSION} speech test (on-device: sherpa-onnx / Vosk) diagnostic log`,
    `Copied: ${new Date().toString()}`,
    `Device: ${ua}`,
    `Browser: Safari version ${/Version\/([\d.]+)/.exec(ua)?.[1] ?? 'unknown'}; ${(navigator as Navigator & { standalone?: boolean }).standalone ? 'Home Screen app' : 'browser tab'}`,
    `Memory hint: ${(navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 'n/a'} GB, cores ${navigator.hardwareConcurrency ?? '?'}`,
    `Lesson: grade 5 ${LESSON.phonics} (${LESSON.id})`,
    `Engine: ${ENGINE_LABEL[ENGINE]}`,
    ...(ENGINE === 'vosk' ? [`Marking: ${MARKING_LABEL[MARKING]}`] : []),
  ];
}

/* ------------------------------------------------------------------ app */

function App() {
  const es = useStore(engineStore, (s) => s.s);
  const [results, setResults] = useState<Results>(loadResults);
  const [active, setActive] = useState<string | null>(null);
  const [live, setLive] = useState<{ text: string; secs: number; listening: boolean }>({ text: '', secs: 0, listening: false });
  const [confirmReset, setConfirmReset] = useState(false);
  /** v0.3.9.Test-2: the cue for the student (wait / speak now / checking / the mark) */
  const [phase, setPhase] = useState<Phase>('idle');
  const [last, setLast] = useState<{ word: string; pass: boolean; heard: string } | null>(null);
  const attempt = useRef<ListenAttempt | null>(null);
  const lastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // the engine tells us when the mic is really listening, and how loud the sound is
  useEffect(() => {
    if (es.kind !== 'ready' || !engine) return;
    engine.onPhase = (ph) => {
      if (ph === 'listening') log('app', 'Cue shown: いま はなして！ / Speak now!');
      setPhase(ph === 'idle' ? 'idle' : ph);
    };
    engine.onLevel = (level) => levelStore.set({ level });
    return () => { if (engine) { engine.onPhase = undefined; engine.onLevel = undefined; } };
  }, [es.kind]);

  useEffect(() => { saveResults(results); }, [results]);

  const cancelTry = () => { attempt.current?.cancel(); attempt.current = null; setActive(null); };

  const showLast = (r: { word: string; pass: boolean; heard: string }) => {
    setLast(r);
    clearTimeout(lastTimer.current);
    lastTimer.current = setTimeout(() => setLast(null), 4000);
  };

  const tap = (w: Word) => {
    if (!engine) return;
    // tapped again: the engine finishes and checks the whole recording, then the try is marked
    if (active === w.word && attempt.current) { log('speech', `Tapped "${w.word}" again: checking now`); engine.stop(); return; }
    attempt.current?.cancel();
    log('speech', `Try "${w.word}"`);
    clearTimeout(lastTimer.current);
    setLast(null);
    levelStore.set({ level: 0 });
    setActive(w.word);
    setLive({ text: '', secs: 10, listening: false });
    const a = new ListenAttempt({
      engine,
      mode: 'word',
      profile: PROFILE,
      onListening: () => setLive((l) => ({ ...l, listening: true })),
      onText: (text) => setLive((l) => ({ ...l, text })),
      onTick: (secs) => setLive((l) => ({ ...l, secs })),
      onDone: (o: AttemptOutcome) => {
        if (attempt.current !== a) return;
        attempt.current = null;
        setActive(null);
        if (o.kind === 'heard') {
          const target = { word: w.word, tolerances: w.tolerances };
          const r: Judged = ENGINE === 'vosk' && MARKING === 'kind'
            ? judgeVosk(target, o.alternatives, voskBackend?.lastClosest ?? null, lexicon)
            : scoreWord(target, o.alternatives, lexicon);
          log('speech', `Marked "${w.word}": ${r.pass ? 'correct' : 'not yet'} (heard "${r.heard}")${r.how ? `: ${r.how}` : ''}`);
          showLast({ word: w.word, pass: r.pass, heard: r.heard });
          setResults((prev) => ({ ...prev, [w.word]: { pass: r.pass || !!prev[w.word]?.pass, heard: r.heard, tries: (prev[w.word]?.tries ?? 0) + 1 } }));
        } else if (o.kind === 'no-speech') {
          showLast({ word: w.word, pass: false, heard: '' });
          setResults((prev) => ({ ...prev, [w.word]: { pass: !!prev[w.word]?.pass, heard: '', tries: (prev[w.word]?.tries ?? 0) + 1 } }));
        } else if (o.kind === 'error') {
          showLast({ word: w.word, pass: false, heard: '' });
          setResults((prev) => ({ ...prev, [w.word]: { pass: !!prev[w.word]?.pass, heard: `⚠️ ${o.code}`, tries: (prev[w.word]?.tries ?? 0) + 1 } }));
        }
      },
    });
    attempt.current = a;
    a.start();
  };

  const reset = () => {
    if (!confirmReset) { setConfirmReset(true); setTimeout(() => setConfirmReset(false), 4000); return; }
    cancelTry();
    setResults({});
    setConfirmReset(false);
    log('app', 'Progress reset');
  };

  const passed = LESSON.words.filter((w) => results[w.word]?.pass).length;

  return (
    <div class="st">
      <header class="st-top">
        <div class="st-title">芭露 Speech test <small>{VERSION}</small></div>
        <nav class="st-engines" aria-label="Speech engine">
          {ENGINES.map((e) => (
            <a key={e} class={`st-btn ${e === ENGINE ? 'primary' : ''}`} href={engineUrl(e)} aria-current={e === ENGINE ? 'page' : undefined}>{ENGINE_LABEL[e]}</a>
          ))}
        </nav>
        {ENGINE === 'vosk' && (
          <nav class="st-engines st-marking" aria-label="Marking">
            <span class="st-marking-label">Marking 採点:</span>
            {(['kind', 'strict'] as const).map((m) => (
              <a key={m} class={`st-btn ${m === MARKING ? 'primary' : ''}`} href={markingUrl(m)} aria-current={m === MARKING ? 'page' : undefined}>{MARKING_LABEL[m]}</a>
            ))}
          </nav>
        )}
        <button type="button" class={`st-btn ${confirmReset ? 'danger' : 'warn'}`} onClick={reset}>
          {confirmReset ? 'もう一度タップでリセット' : '🔄 Reset progress / リセット'}
        </button>
      </header>

      <EngineCard s={es} />

      <section class="st-lesson">
        <h1>Grade 5 · {LESSON.phonics} <span class="st-sub">{LESSON.title}</span></h1>
        <p class="st-score">⭕ {passed} / {LESSON.words.length}</p>
        <div class="st-grid">
          {LESSON.words.map((w) => {
            const r = results[w.word];
            const isActive = active === w.word;
            return (
              <button type="button" key={w.word} disabled={es.kind !== 'ready'}
                class={`st-card ${isActive ? `active cue-${phase}` : ''} ${r?.pass ? 'pass' : r ? 'miss' : ''}`}
                onClick={() => tap(w)}>
                <span class="st-art">{w.art}</span>
                <span class="st-word">{w.word}</span>
                <span class="st-jp">{stripRuby(w.jp)}</span>
                <span class="st-heard">
                  {isActive
                    ? <CardCue phase={phase} text={live.text} />
                    : r ? `${r.pass ? '⭕' : '🔁'} ${r.heard ? `“${r.heard}”` : 'nothing heard'} · ${r.tries}×` : ''}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <Logs />

      <CueBar phase={active ? phase : 'idle'} word={active} last={last} />
    </div>
  );
}

/* ------------------------------------------------------------- the cue */

type Phase = 'idle' | 'opening' | 'listening' | 'checking';
const levelStore = createStore<{ level: number }>({ level: 0 });

/** Short words for the card itself. */
function CardCue({ phase, text }: { phase: Phase; text: string }) {
  if (phase === 'listening') return <span class="cue-now">🗣️ いま はなして！{text ? ` “${text}”` : ''}</span>;
  if (phase === 'checking') return <span>⏳ チェックちゅう…</span>;
  return <span>✋ まってね…</span>;
}

/**
 * A big bar at the bottom of the screen, so the student always sees what to do:
 * grey "wait", then green "speak now" (only once the mic really hears), then blue "checking".
 */
function CueBar({ phase, word, last }: { phase: Phase; word: string | null; last: { word: string; pass: boolean; heard: string } | null }) {
  const level = useStore(levelStore, (s) => s.level);
  if (phase === 'idle' || !word) {
    if (!last) return null;
    return (
      <div class={`st-cue ${last.pass ? 'cue-pass' : 'cue-miss'}`} role="status" aria-live="polite">
        <div class="cue-big">{last.pass ? '⭕ できた！' : '🔁 もう一回'}</div>
        <div class="cue-small">{last.pass ? 'Great!' : 'Try again'} · {last.word}{last.heard ? ` (“${last.heard}”)` : ''}</div>
      </div>
    );
  }
  const hearing = phase === 'listening' && level > 0.05;
  return (
    <div class={`st-cue cue-${phase}`} role="status" aria-live="assertive">
      {phase === 'opening' && <>
        <div class="cue-big">✋ まってね…</div>
        <div class="cue-small">Wait… マイクを じゅんびしているよ</div>
      </>}
      {phase === 'listening' && <>
        <div class="cue-big">{hearing ? '👂 きいているよ…' : '🗣️ いま はなして！'}</div>
        <div class="cue-small">{hearing ? 'I can hear you…' : 'Speak now!'} · <b>{word}</b></div>
        <div class="cue-meter" aria-hidden="true"><div style={{ width: `${Math.min(100, Math.round(level * 250))}%` }} /></div>
      </>}
      {phase === 'checking' && <>
        <div class="cue-big">⏳ チェックちゅう…</div>
        <div class="cue-small">Checking…</div>
      </>}
    </div>
  );
}

function EngineCard({ s }: { s: EngineState }) {
  if (s.kind === 'ready') {
    return (
      <div class="st-engine ok">
        ✅ Speech engine ready ({s.fromDevice ? 'loaded from this iPad' : 'downloaded and saved on this iPad'}). Tap a card and say the word.
      </div>
    );
  }
  if (s.kind === 'failed') {
    return (
      <div class="st-engine bad" role="alert">
        ⚠️ The speech engine could not start: {s.message}
        <button type="button" class="st-btn" onClick={() => void startEngine()}>Try again</button>
      </div>
    );
  }
  const p = s.kind === 'loading' ? s.progress : null;
  const pct = p ? Math.round((p.loaded / p.total) * 100) : 0;
  return (
    <div class="st-engine">
      <div>{s.kind === 'loading' ? s.step : 'Checking…'}{p ? ` ${(p.loaded / 1e6).toFixed(1)} / ${(p.total / 1e6).toFixed(1)} MB` : ''}</div>
      <div class="st-bar"><div style={{ width: `${pct}%` }} /></div>
    </div>
  );
}

function Logs() {
  const lines = useStore(logStore, (s) => s.lines);
  const [micOnly, setMicOnly] = useState(false);
  const [copied, setCopied] = useState('');
  const box = useRef<HTMLPreElement>(null);
  const shown = micOnly ? lines.filter((l) => l.kind === 'mic' || l.kind === 'speech' || l.kind === 'error') : lines;
  useEffect(() => { const el = box.current; if (el) el.scrollTop = el.scrollHeight; }, [shown.length]);

  const copy = async () => {
    const text = logText(diagnosticHeader());
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select(); ok = document.execCommand('copy'); ta.remove();
      } catch { ok = false; }
    }
    setCopied(ok ? '✓ Copied' : 'Copy failed');
    setTimeout(() => setCopied(''), 2500);
  };

  return (
    <section class="st-logs">
      <div class="st-logs-tools">
        <h2>📋 Logs</h2>
        <button type="button" class="st-btn primary" onClick={() => void copy()}>{copied || 'Copy logs'}</button>
        <label><input type="checkbox" checked={micOnly} onChange={(e) => setMicOnly((e.target as HTMLInputElement).checked)} /> Mic + speech only</label>
        <span class="st-count">{shown.length} lines</span>
        <button type="button" class="st-btn" onClick={() => { clearLog(); log('app', 'Logs cleared'); }}>Clear logs</button>
        <button type="button" class="st-btn" onClick={() => { voskBackend?.close(); void deleteSavedModel().then(() => { flushLog(); location.reload(); }); }}>Delete saved engine + reload</button>
      </div>
      <pre ref={box} class="st-log-box" lang="en">
        {shown.length ? shown.map((l, i) => <span key={i} class={`log-${l.kind}`}>{formatLine(l)}{'\n'}</span>) : 'No log lines yet.'}
      </pre>
    </section>
  );
}

/* ---------------------------------------------------------------- start */

installErrorLogging();
log('app', `Speech test ${VERSION} opened (${navigator.userAgent.match(/OS [\d_]+|Version\/[\d.]+/g)?.join(', ') ?? 'unknown browser'})`);
window.addEventListener('pagehide', () => { log('app', 'Page closed or reloaded'); flushLog(); });
render(<App />, document.getElementById('app')!);
void startEngine();
