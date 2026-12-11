# 芭露 v0.3.9.Test: on-device speech test page (sherpa-onnx)

A one-page test site with only the grade 5 lesson 食べ物 (Food, `g5-v28`), the Logs and a reset
button. It listens with sherpa-onnx running inside the Safari tab instead of Safari's own speech
service, to see whether the iPad mic problems come back.

Live folder: `../v0.3.9-test/` (built output). The main app at the site root is unchanged.

## What is new and what is reused

New (speech only):
- `src/speech/sherpaEngine.ts`: a `SpeechEngine` that opens the mic per try, streams sound to a worker, and logs mic timings and loudness.
- `src/speech/sherpaWorker.ts`: runs the recogniser in a background worker.
- `src/speech/modelStore.ts`: downloads the engine once (about 56 MB), saves it in Cache Storage, and logs storage quota and `persist()`.
- `src/speechTest/*`: the test page.
- `src/speech/types.ts`: one change: `kind` can be `'sherpa'`.

Reused unchanged from v0.3.9: `ListenAttempt` (src/speech/attempt.ts), `scoreWord` and the lexicon, the log store, the lesson data.

## Build

Copy these files over the v0.3.9 source tree, then:

    npx vite build -c vite.speechtest.config.ts   # output: dist-speech-test/

`public-speech-test/sherpa/` holds the engine files listed below (not repeated here, see `../v0.3.9-test/sherpa/`).

## Engine and model

- Model: `sherpa-onnx-streaming-zipformer-en-20M-2023-02-17` (int8), from the k2-fsa/sherpa-onnx GitHub releases, Apache-2.0. Trained on LibriSpeech (adult audiobook English).
- Web engine: `sherpa-onnx-wasm-main-asr.{js,wasm}` + `sherpa-onnx-asr.js`, official sherpa-onnx web build as repackaged in the npm package `speech-asr@1.1.6` (MIT). sherpa-onnx itself is Apache-2.0. `scripts/patch-glue.mjs` removes the bundled `.data` preload so the model can come from Cache Storage instead.

## Test switches

- `?boost=0`: turns off the lesson-word boost (hotwords), to compare.
- "Delete saved engine + reload" in the Logs: forces a fresh download.
