/** The one interface every speech engine implements. Screens only ever see this. */

export type SpeechMode = 'word' | 'sentence';

export type SpeechErrorCode =
  | 'unsupported'
  | 'blocked-permission'
  | 'blocked-embed'
  | 'no-microphone'
  | 'network'
  | 'no-speech'
  /** v0.3.7: Safari's speech service refuses every start ("aborted" within a few ms) until the page is reloaded */
  | 'stuck'
  | 'unknown';

export interface StartOptions {
  mode: SpeechMode;
  lang?: string;
  maxAlternatives?: number;
}

export interface EngineHandlers {
  /** text still being worked out (replaces the previous interim text) */
  interim?: (text: string) => void;
  /** a finished segment, best guess first */
  final?: (alternatives: string[]) => void;
  end?: () => void;
  error?: (code: SpeechErrorCode) => void;
  /** the browser's listener has actually been started (after any wait for the previous one) */
  begin?: () => void;
  /**
   * v0.3.7: the listener was refused straight away ("aborted" within STUCK_ABORT_MS of starting,
   * nothing heard). Arrives just before `end`.
   */
  refused?: () => void;
}

export interface SpeechEngine {
  readonly kind: 'webspeech' | 'null' | 'sherpa';
  readonly available: boolean;
  setHandlers(h: EngineHandlers): void;
  start(opts: StartOptions): void;
  /** stop listening but deliver any pending result */
  stop(): void;
  /** stop at once and drop everything; no further events */
  abort(): void;
}
