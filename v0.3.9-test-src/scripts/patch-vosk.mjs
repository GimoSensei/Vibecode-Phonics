/**
 * v0.3.9.Test-5: makes a copy of vosk-browser 0.0.8 that does not use IndexedDB.
 *
 * Why: on the iPad the Vosk engine never got past "checking for a saved copy". vosk-browser keeps
 * the unpacked model in IndexedDB, and Safari's IndexedDB can stop answering (it never says yes
 * or no), so the engine waits forever. The other two engines use Cache Storage, which works on
 * the same iPad.
 *
 * What changes, inside vosk-browser's background worker only:
 * - the model is unpacked into memory, not into IndexedDB;
 * - the model archive is read from Cache Storage (the page saves it there first, with a progress
 *   bar) and only downloaded if it is not there;
 * - each step is reported back to the page ("baro-log" messages), so the test page's log shows
 *   where it is.
 *
 * Run after `npm install`:  node scripts/patch-vosk.mjs
 * Output: src/vendor/vosk-browser-baro.js (an ES module with createModel and Model).
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(root, 'node_modules/vosk-browser/dist/vosk.js');
const OUT = resolve(root, 'src/vendor/vosk-browser-baro.js');

const pkg = JSON.parse(readFileSync(resolve(root, 'node_modules/vosk-browser/package.json'), 'utf8'));
if (pkg.version !== '0.0.8') throw new Error(`expected vosk-browser 0.0.8, found ${pkg.version}`);

let lib = readFileSync(SRC, 'utf8');

/** Replaces exactly one match, or stops the build. */
function once(text, find, replace, what) {
  const n = typeof find === 'string' ? text.split(find).length - 1 : (text.match(new RegExp(find.source, find.flags.includes('g') ? find.flags : find.flags + 'g')) ?? []).length;
  if (n !== 1) throw new Error(`patch "${what}": expected 1 match, found ${n}`);
  return text.replace(find, replace);
}

/* ------------------------------------------------------------- the worker */

const m = /createBase64WorkerFactory\('([A-Za-z0-9+/=]+)'/.exec(lib);
if (!m) throw new Error('worker code not found');
let worker = Buffer.from(m[1], 'base64').toString('latin1');

// a small helper at the top (the loader drops the first line, so it goes after it)
worker = once(worker, '/* rollup-plugin-web-worker-loader */\n',
  '/* rollup-plugin-web-worker-loader */\n' +
  'function baroLog(m) { try { self.postMessage({ event: "baro-log", message: String(m) }); } catch (e) { /* ignore */ } }\n',
  'baroLog helper');

// 1. no IndexedDB: keep the model in memory
worker = once(worker,
  /this\.Vosk\.FS\.mount\(this\.Vosk\.IDBFS, \{\}, storagePath\);\s*return this\.Vosk\.syncFilesystem\(true\);/,
  'baroLog("Vosk worker started; the model is kept in memory (no IndexedDB)");\n                    return Promise.resolve();',
  'skip IDBFS mount');
worker = once(worker,
  /this\.logger\.verbose\(`Syncing filesystem`\);\s*return this\.Vosk\.syncFilesystem\(false\);/,
  'return Promise.resolve();',
  'skip IDBFS sync');

// 2. read the archive from Cache Storage first
worker = once(worker,
  'let response=yield fetch(url);',
  'let response;try{if(self.caches){response=yield caches.match(url)}}catch(e){baroLog("Could not read the saved copy: "+e);response=undefined}' +
  'if(response){baroLog("Reading the model from the copy saved on this device")}else{baroLog("Model not saved on this device: downloading it from the website");response=yield fetch(url)}',
  'cache first');

// 3. progress messages
worker = once(worker, 'yield extract(archivePath,localPath,true);',
  'baroLog("Unpacking the model");yield extract(archivePath,localPath,true);', 'unpack log');
worker = once(worker, 'this.model = new this.Vosk.Model(modelPath);',
  'baroLog("Loading the model into the speech engine");\n                    this.model = new this.Vosk.Model(modelPath);', 'model log');

if (/[^\x00-\x7f]/.test(worker.replace(/data:application\/octet-stream;base64,[A-Za-z0-9+/=]+/, ''))) {
  // the loader decodes the worker as Latin-1, so new text must stay ASCII
  throw new Error('worker has non-ASCII text');
}
const encoded = Buffer.from(worker, 'latin1').toString('base64');
lib = lib.replace(m[1], () => encoded);

/* -------------------------------------------- the library as an ES module */

lib = once(lib,
  /\(function \(global, factory\) \{[\s\S]*?\}\)\(this, \(function \(exports\) \{ 'use strict';/,
  "const __vosk = {};\n(function (exports) { 'use strict';",
  'module header');
lib = once(lib, /\n\}\)\);\s*$/,
  '\n})(__vosk);\nexport const createModel = __vosk.createModel;\nexport const Model = __vosk.Model;\n',
  'module footer');

lib = '/* eslint-disable */\n// @ts-nocheck\n' +
  '// vosk-browser 0.0.8 (Apache-2.0, https://github.com/ccoreilly/vosk-browser), patched by scripts/patch-vosk.mjs:\n' +
  '// no IndexedDB, model archive read from Cache Storage, step messages for the test page log.\n' + lib;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, lib);
console.log(`wrote ${OUT} (${(lib.length / 1e6).toFixed(1)} MB)`);
