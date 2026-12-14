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
- `src/speech/voskBackend.ts`: the Vosk engine (Test-4), speaking the same messages as the worker so the mic, recording and cue code is shared.
- `src/speechTest/*`: the test page.
- `src/speech/types.ts`: one change: `kind` can be `'sherpa'`.

Reused unchanged from v0.3.9: `ListenAttempt` (src/speech/attempt.ts), `scoreWord` and the lexicon, the log store, the lesson data.

## Build

Copy these files over the v0.3.9 source tree, then:

    npm install --save-dev vosk-browser@0.0.8     # Test-4 only
    npx vite build -c vite.speechtest.config.ts   # output: dist-speech-test/

`public-speech-test/sherpa/` and `public-speech-test/vosk/` hold the engine files listed below (not repeated here, see `../v0.3.9-test/sherpa/` and `../v0.3.9-test/vosk/`).

## v0.3.9.Test-2 (fix for "sun" heard as "n")

- Cause: the streaming model drops the first sound of a word when the sound starts with no silence before it. Each try now starts with 1 s of silence before the mic's sound.
- Each try is also recorded (MediaRecorder) and the whole recording is checked again at the end. Both results go to the marking, and the try counts if either matches.
- The mic now opens before the sound input is made (iPads can run a sound input made earlier at the wrong speed). The iPad's voice processing is switched off, and an AudioWorklet collects the sound, with ScriptProcessor as the fallback.
- A second engine to compare: `?engine=moonshine` (Moonshine tiny, made for short clips). Buttons at the top switch engines.
- The logs show both results, the rate the sound arrived at, and which collector was used.

## v0.3.9.Test-3 (clearer "speak now" cue)

- A big bar at the bottom of the screen shows what to do: grey ✋ まってね… (wait) while the mic gets ready, green 🗣️ いま はなして！ (speak now) only once real sound is arriving from the mic, 👂 きいているよ… with a level bar while the student talks, blue ⏳ チェックちゅう… while checking, then ⭕ できた！ or 🔁 もう一回.
- The active card shows the same cue. The second of silence the engine needs is added by the app, so students can speak as soon as the green cue appears.

## v0.3.9.Test-4 (Vosk as a third engine)

- `?engine=vosk`, or the Vosk button at the top. Vosk (Kaldi) is told only the lesson's 18 words plus "[unk]" (anything else), so it always answers with a lesson word or "not a lesson word".
- Because it can only pick from the list, it does not invent half-words like "mburber". The other side: anything that is not a lesson word comes out as "not a lesson word", and a sound before the word ("um… pizza", but also "I like pizza") comes out as "not a lesson word pizza". That counts as a pass, the same way the main app already accepts one "uh" or "um" before the word.
- First visit downloads the model (41 MB) and the Vosk library (5.6 MB). Vosk unpacks the model and keeps it in the iPad's IndexedDB (database "/vosk"); later visits start in about a second without downloading it.
- "Delete saved engine + reload" now also stops Vosk and deletes its saved copy.
- Headless Chrome with a fake mic (TTS voice): 18 of 18 lesson words passed, a wrong word ("pizza" on the Hamburger card) was marked wrong, and a sentence that is not a lesson word came out as "not a lesson word".

## Engine and model

- Model: `sherpa-onnx-streaming-zipformer-en-20M-2023-02-17` (int8), from the k2-fsa/sherpa-onnx GitHub releases, Apache-2.0. Trained on LibriSpeech (adult audiobook English).
- Moonshine tiny int8 (`sherpa-onnx-moonshine-tiny-en-int8`), from the same releases, MIT licence (Useful Sensors). 124 MB.
- Vosk: `vosk-model-small-en-us-0.15` from Alpha Cephei, Apache-2.0. Repacked from the uploaded zip as `vosk/vosk-model-small-en-us-0.15.tar.gz` (the format vosk-browser reads); the files inside are unchanged. Library: `vosk-browser@0.0.8` (npm), Apache-2.0.
- Web engine: `sherpa-onnx-wasm-main-asr.{js,wasm}` + `sherpa-onnx-asr.js`, official sherpa-onnx web build as repackaged in the npm package `speech-asr@1.1.6` (MIT). sherpa-onnx itself is Apache-2.0. `scripts/patch-glue.mjs` removes the bundled `.data` preload so the model can come from Cache Storage instead.

## Test switches

- `?boost=0`: turns off the lesson-word boost (hotwords), to compare.
- "Delete saved engine + reload" in the Logs: forces a fresh download.
