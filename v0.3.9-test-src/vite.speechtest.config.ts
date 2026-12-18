/**
 * v0.3.9.Test: builds the one-page speech test site (grade 5 食べ物 lesson + logs) that uses the
 * sherpa-onnx engine. Output: dist-speech-test/ (index.html, assets/, sherpa/ engine and model).
 */
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';

const LESSON_ID = 'g5-v28'; // grade 5, Pg. 10・食べ物 (Food)

/** `import lesson from 'virtual:test-lesson'` gives just this one lesson, not the whole curriculum. */
function testLesson(): Plugin {
  const id = 'virtual:test-lesson';
  return {
    name: 'test-lesson',
    resolveId: (s) => (s === id ? '\0' + id : undefined),
    load(s) {
      if (s !== '\0' + id) return;
      const data = JSON.parse(readFileSync(new URL('./data/baro_curriculum.json', import.meta.url), 'utf8'));
      let found: unknown = null;
      const walk = (v: unknown): void => {
        if (found || !v || typeof v !== 'object') return;
        if ((v as { id?: string }).id === LESSON_ID) { found = v; return; }
        Object.values(v as object).forEach(walk);
      };
      walk(data.grades);
      if (!found) throw new Error(`lesson ${LESSON_ID} not found`);
      // v0.3.9.Test-7: look-alike words (rice / lice) for this lesson's words, made by
      // scripts/make-rivals.py, so Vosk can tell them apart
      const pairs = JSON.parse(readFileSync(new URL('./data/minimal_pairs.json', import.meta.url), 'utf8')) as Record<string, string[]>;
      const lessonWords = (found as { words: { word: string; tolerances?: string[] }[] }).words
        .flatMap((w) => [w.word, ...(w.tolerances ?? [])])
        .flatMap((t) => t.toLowerCase().match(/[a-z']+/g) ?? []);
      const rivals: Record<string, string[]> = {};
      for (const t of new Set(lessonWords)) if (pairs[t]) rivals[t] = pairs[t]!;
      return `export default ${JSON.stringify({ ...(found as object), rivals })};`;
    },
  };
}

export default defineConfig({
  root: 'speech-test',
  base: './',
  publicDir: '../public-speech-test',
  plugins: [preact(), testLesson()],
  worker: { format: 'iife' },
  build: {
    outDir: '../dist-speech-test',
    emptyOutDir: true,
    target: ['safari15', 'chrome100'],
    reportCompressedSize: false,
  },
});
