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
- `src/speech/voskJudge.ts` (Test-6): Kind marking for Vosk; tests in `tests/voskJudge.test.ts`.
- `src/speech/talkingPart.ts` (Test-6): trims a recording to the talking part (moved out of the worker so Vosk can use it too).
- `scripts/patch-vosk.mjs` (Test-5): makes `src/vendor/vosk-browser-baro.js`, a copy of vosk-browser that does not use IndexedDB.
- `scripts/make-rivals.py` and `data/minimal_pairs.json` (Test-7): look-alike words for every curriculum word, so Vosk can tell "rice" from "lice".
- `src/speechTest/*`: the test page.
- `src/speech/types.ts`: one change: `kind` can be `'sherpa'`.

Reused unchanged from v0.3.9: `ListenAttempt` (src/speech/attempt.ts), `scoreWord` and the lexicon, the log store, the lesson data.

## Build

Copy these files over the v0.3.9 source tree, then:

    npm install --save-dev vosk-browser@0.0.8     # Test-4 and later
    node scripts/patch-vosk.mjs                   # Test-5: writes src/vendor/vosk-browser-baro.js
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
- First visit downloads the model (41 MB) and the Vosk library (5.6 MB). Vosk unpacks the model and keeps it in the iPad's IndexedDB (database "/vosk"); later visits start in about a second without downloading it. (Changed in Test-5: see below.)
- "Delete saved engine + reload" now also stops Vosk and deletes its saved copy.
- Headless Chrome with a fake mic (TTS voice): 18 of 18 lesson words passed, a wrong word ("pizza" on the Hamburger card) was marked wrong, and a sentence that is not a lesson word came out as "not a lesson word".

## v0.3.9.Test-5 (fix: Vosk stuck on "checking" on the iPad)

- Cause: Test-4 asked IndexedDB (a storage area in Safari) whether Vosk was already saved, and vosk-browser itself kept the unpacked model there. On the iPad IndexedDB never answered, so the page waited on "Checking…" forever and the download never started. The same thing happens in Chrome when IndexedDB is made to hang, so the cause is confirmed there; the iPad's own log wasn't available.
- Fix: Vosk no longer uses IndexedDB at all. The page saves the model archive in Cache Storage with a progress bar, as the other two engines do (and those already load on the iPad). vosk-browser is patched (`scripts/patch-vosk.mjs`) to read the archive from there and unpack it in memory.
- Nothing waits forever any more: storage checks give up after 3 to 5 seconds, and loading Vosk gives up after 2 minutes with a message and a "Try again" button. A damaged saved copy is removed, so "Try again" downloads a fresh one.
- The log shows each loading step with its time: worker started, reading the saved copy, unpacking, loading the model.
- Tests in Chrome with a fake mic: with IndexedDB made to hang, Test-4 stayed on "Checking…" past 60 s and never downloaded; Test-5 was ready in 2.5 s and in 1.9 s after a reload, downloaded the model only once, and created no IndexedDB data. A missing file and a damaged file both showed an error instead of waiting. Lesson words, the speak-now cue and the Standard engine still work.

## v0.3.9.Test-6 (kinder marking for Vosk)

Dominic found Vosk worked but marked too strictly. Vosk is told the lesson's words plus "[unk]" (anything else), and with a Japanese accent it often decides the word sounds more like "anything else". New "Marking" buttons appear with Vosk: **やさしい Kind** (the default) and **きびしい Strict** (Test-5's marking, or `?marking=strict`).

Kind marking (`src/speech/voskJudge.ts`) also accepts:
- the word with unclear sounds around it ("um… hamburger", "hamburger [cough]");
- most of a phrase, with an unclear sound in place of the rest ("[unk] fish" for "grilled fish");
- "curry rice" for "curry and rice" (a joining "and" may be left out, as in カレーライス);
- the closest lesson word: when Vosk heard only unclear sounds, the talking part of the recording is heard again without "[unk]", so Vosk has to pick a lesson word. It counts only if it picks this card's word.

A different lesson word is never accepted. Also, for both markings:
- the lesson's tolerated forms ("noodle" for "Noodles") are now in Vosk's word list, so Vosk can hear them;
- an unclear sound before the word no longer ends the try at once: Vosk listens 1.5 s more for the word;
- the try ends 1.5 s after the student stops talking. Before, Vosk waited about 5 s after a word it couldn't place, which felt stuck.

### Checks

In headless Chrome, each try played a TTS recording through a stand-in mic with quiet room noise. Kind and Strict were compared on the same 132 tries.

| Recordings | Strict (Test-5) | Kind |
|---|---|---|
| Native voice, 18 words | 18 | 18 |
| Mild Japanese accent, 20 | 16 | 20 |
| Strong katakana accent, 20 | 7 | 12 |
| "えーと" before the word / noise after it, 6 | 6 | 6 |
| A different lesson word on the card, 36 (should fail) | 0 | 0 |
| The Japanese word for the card (からあげ, ごはん, パン…), 8 (should fail) | 0 | 0 |
| Non-lesson words on the card they sound most like, 32 (should fail; picked to be hard) | 5 | 9 |

Notes on the checks:
- The 4 extra wrong passes in Kind were "water" and "tomato" on Hamburger, "ham" on Jam, and なに on Noodles.
- Both markings pass "burger", "cake", "soap" and "lice" as hamburger, steak, soup and rice. Vosk can only choose between the lesson's words.
- The average try took 4.8 s in Kind and 4.5 s in Strict. Before this change, a try Vosk couldn't place took about 9 s.
- The unit tests for the marking rules are in `tests/voskJudge.test.ts`. The whole suite passes: 230 tests.

## v0.3.9.Test-7 (Vosk tells "rice" from "lice")

- Cause: Vosk can only answer with words on its list. With only "rice" on the list, a student who said "lice" was heard as "rice", in both markings.
- Fix: for every curriculum word, `scripts/make-rivals.py` finds real English words that differ by one sound Japanese learners often mix up: L/R, B/V, S/TH, Z/TH, T/TH, D/TH, F/H, S/SH, Z/J, and the vowel pairs in sheep/ship, cat/cut, cat/cot, cut/cot and pool/pull. It uses the CMU Pronouncing Dictionary and keeps only words Vosk knows. Homophones of the word ("read"/"reed") and rude words are left out. 367 of the 972 curriculum words have look-alikes (581 in all), saved in `data/minimal_pairs.json`.
- The page adds the lesson's look-alikes to Vosk's list, so Vosk has to choose between "rice" and "lice". A look-alike is never accepted, in Kind or Strict marking. The log lists them when Vosk starts. For 食べ物: fried→flied, fries→flies, fish→fis, hot→hat/hoth/hut, curry→carry/cully, rice→lice, salad→solid, soup→shoop, ball→bore, bread→bled.
- Only the Vosk engine uses them.

### Checks

12 different voices (LibriTTS-R, offline), each saying the 18 lesson words and 12 mistakes ("lice", "flied chicken", "hat dog", "bled", "solid", "shoop", "rice bore"…), 360 recordings:

| | Without look-alikes (Test-6) | With look-alikes |
|---|---|---|
| Correct word passed, 216 | 216 | 215 |
| Mistake caught, 144 | 1 | 139 |

- "lice" was caught for all 12 voices, and "rice" passed for all 12.
- Missed: "carry and rice" for 3 voices (many Americans say "carry" and "curry" almost the same), "flied chicken" and "hat dog" once each. The one correct word that failed was "soup", heard as "shoop".
- In headless Chrome with a fake mic (the Piper "amy" voice), 13 of 15 mistakes were caught in both markings. That one voice's "rice" was heard as "lice" and "salad" as "solid", so its correct words passed 16 of 18. When a sound is between L and R, Vosk can pick either side.
- With the strong katakana accent recordings, Kind passed 28 of 40 (was 32) and Strict 21 of 40 (was 23). Some new fails are what a pronunciation app should do (a "bread" that sounded like "bled", "raisu booru" heard as "rice bore"); some are not ("piza" heard as "fis").

### What a word list can't do

A look-alike can only be caught when the mistake is itself a real English word that Vosk knows. "lice", "flied" and "bled" are; "sarad" (salad), "omeret" (omelet) and "hambulgel" are not, so Vosk still picks the closest lesson word for them. Across the curriculum, 131 of the 458 possible L/R swaps (29%) make such a word, and 517 of 3,283 swaps from all the pairs above (16%). The small Vosk model's word list is built into the model, so made-up words can't be added. Catching every swap needs a checker that hears sounds, not words.

## Engine and model

- Model: `sherpa-onnx-streaming-zipformer-en-20M-2023-02-17` (int8), from the k2-fsa/sherpa-onnx GitHub releases, Apache-2.0. Trained on LibriSpeech (adult audiobook English).
- Moonshine tiny int8 (`sherpa-onnx-moonshine-tiny-en-int8`), from the same releases, MIT licence (Useful Sensors). 124 MB.
- Vosk: `vosk-model-small-en-us-0.15` from Alpha Cephei, Apache-2.0. Repacked from the uploaded zip as `vosk/vosk-model-small-en-us-0.15.tar.gz` (the format vosk-browser reads); the files inside are unchanged. Library: `vosk-browser@0.0.8` (npm), Apache-2.0.
- Web engine: `sherpa-onnx-wasm-main-asr.{js,wasm}` + `sherpa-onnx-asr.js`, official sherpa-onnx web build as repackaged in the npm package `speech-asr@1.1.6` (MIT). sherpa-onnx itself is Apache-2.0. `scripts/patch-glue.mjs` removes the bundled `.data` preload so the model can come from Cache Storage instead.

## Test switches

- `?boost=0`: turns off the lesson-word boost (hotwords), to compare.
- "Delete saved engine + reload" in the Logs: forces a fresh download.
