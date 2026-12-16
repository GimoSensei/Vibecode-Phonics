/**
 * v0.3.9.Test-6: "Kind" marking for the Vosk engine.
 *
 * Vosk is told the lesson's words plus "[unk]" (anything else). With a Japanese accent, Vosk
 * often decides a lesson word sounds more like "anything else" than like the word, so the try was
 * marked wrong although the student said the right word. Kind marking accepts, in this order:
 *
 *  1. clear: the normal marking passes (the same rules as the main app);
 *  2. unclear sounds around it: the word was heard, with an unclear sound before, after or
 *     between ("um… hamburger", "hamburger [cough]");
 *  3. most of the phrase: in a phrase of two or more words, at least one word was heard in its
 *     place and the rest was unclear ("[unk] fish" for "grilled fish");
 *  4. closest lesson word: Vosk heard no other lesson word, and when it has to choose one of the
 *     lesson's words, it chooses this one (the `closest` hearing, made without "[unk]").
 *
 * Also, as Japanese say カレーライス, a joining "and" may be left out of a phrase of three or more
 * words ("curry rice" for "curry and rice").
 *
 * A different lesson word is never accepted ("pizza" on the Hamburger card is still wrong).
 */
import type { Lexicon } from '../core/lexicon';
import { normalizeTokens, tokensMatch } from '../core/normalize';
import { acceptedForms, scoreWord, type WordTarget } from '../core/score';
import { UNKNOWN_SOUND } from './sherpaEngine';

export type Marking = 'kind' | 'strict';

export type KindReason = 'clear' | 'unclear sounds around it' | 'most of the phrase' | 'closest lesson word';

export interface Judged {
  pass: boolean;
  /** what to show as heard */
  heard: string;
  /** why it passed (only when it passed) */
  how?: KindReason;
}

const UNK = '\u0000unk';
const FILLERS = new Set(['uh', 'um', 'the', 'a', 'an']);

/** Adds the target without a joining "and" ("curry rice" for "curry and rice"). */
export function kindTarget(target: WordTarget): WordTarget {
  const extra: string[] = [];
  for (const t of [target.word, ...(target.tolerances ?? [])]) {
    const words = t.trim().split(/\s+/);
    if (words.length > 2 && words.some((w) => w.toLowerCase() === 'and')) extra.push(words.filter((w) => w.toLowerCase() !== 'and').join(' '));
  }
  return { word: target.word, tolerances: [...(target.tolerances ?? []), ...extra] };
}

/** Words of a hearing, with each unclear sound as one UNK token. */
function tokensOf(alt: string, lex: Lexicon): string[] {
  const out: string[] = [];
  alt.split(UNKNOWN_SOUND).forEach((part, i) => {
    if (i > 0 && out[out.length - 1] !== UNK) out.push(UNK);
    out.push(...normalizeTokens(part, lex));
  });
  return out;
}

const stripUnknown = (alt: string) => alt.split(UNKNOWN_SOUND).join(' ').replace(/\s+/g, ' ').trim();

export function judgeVosk(target: WordTarget, alternatives: string[], closest: string | null, lex: Lexicon): Judged {
  const first = alternatives.find((a) => a.trim())?.trim() ?? '';
  const plain = scoreWord(target, alternatives, lex);
  if (plain.pass) return { pass: true, heard: plain.heard, how: 'clear' };

  const kt = kindTarget(target);
  const forms = acceptedForms(kt, lex);

  // 1b. the plain rules, with "and" allowed to be left out
  const kinder = scoreWord(kt, alternatives, lex);
  if (kinder.pass) return { pass: true, heard: kinder.heard, how: 'clear' };

  // 2. unclear sounds around the word
  for (const alt of alternatives) {
    const core = stripUnknown(alt);
    if (core && core !== alt.trim() && scoreWord(kt, [core], lex).pass) return { pass: true, heard: alt.trim(), how: 'unclear sounds around it' };
  }

  // 3. most of the phrase
  for (const alt of alternatives) {
    const toks = tokensOf(alt, lex);
    for (const f of forms) {
      if (f.length < 2 || toks.length !== f.length) continue;
      let heard = 0;
      let unclear = 0;
      let ok = true;
      toks.forEach((t, i) => {
        if (t === UNK) unclear++;
        else if (tokensMatch(t, f[i]!, lex)) heard++;
        else ok = false;
      });
      if (ok && heard >= 1 && unclear >= 1) return { pass: true, heard: alt.trim(), how: 'most of the phrase' };
    }
  }

  // 4. the closest lesson word, if nothing heard was a different word
  if (closest && closest.trim()) {
    const targetWords = forms.flat();
    const onlyTarget = alternatives.every((alt) =>
      tokensOf(alt, lex).every((t) => t === UNK || FILLERS.has(t) || targetWords.some((w) => tokensMatch(t, w, lex))));
    if (onlyTarget && scoreWord(kt, [closest], lex).pass) return { pass: true, heard: `≈ ${closest.trim()}`, how: 'closest lesson word' };
  }

  return { pass: false, heard: first || (closest ? `≈ ${closest.trim()}` : '') };
}
