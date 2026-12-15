/**
 * v0.3.9.Test: gets the speech engine's files onto the iPad.
 *
 * The first visit downloads them (about 56 MB, or 136 MB for Moonshine) with a progress bar and saves them in Safari's
 * Cache Storage. Later visits read them from the iPad, so they open quickly and work offline.
 * Safari may still clear the saved copy (low storage, or the site unused for 7 days); when that
 * happens the files are simply downloaded again.
 */
import { log } from '../app/log';
import type { SherpaEngineName } from './sherpaWorker';

export const CACHE_NAME = 'baro-speech-sherpa-v1';

export interface ModelFile { name: string; path: string; bytes: number }

const WASM_FILE: ModelFile = { name: 'sherpa-onnx-wasm-main-asr.wasm', path: 'sherpa-onnx-wasm-main-asr.wasm', bytes: 11_840_286 };

/** Sizes are used for the progress bar when the server does not say how big a file is. */
export const MODEL_FILES: Record<SherpaEngineName, ModelFile[]> = {
  zipformer: [
    WASM_FILE,
    { name: 'encoder.int8.onnx', path: 'model/encoder.int8.onnx', bytes: 42_845_182 },
    { name: 'decoder.int8.onnx', path: 'model/decoder.int8.onnx', bytes: 539_499 },
    { name: 'joiner.int8.onnx', path: 'model/joiner.int8.onnx', bytes: 259_572 },
    { name: 'tokens.txt', path: 'model/tokens.txt', bytes: 5_048 },
  ],
  // v0.3.9.Test-2: Moonshine tiny (Useful Sensors, MIT licence), made for short clips
  moonshine: [
    WASM_FILE,
    { name: 'preprocess.onnx', path: 'moonshine/preprocess.onnx', bytes: 6_800_738 },
    { name: 'encode.int8.onnx', path: 'moonshine/encode.int8.onnx', bytes: 18_249_187 },
    { name: 'uncached_decode.int8.onnx', path: 'moonshine/uncached_decode.int8.onnx', bytes: 53_216_096 },
    { name: 'cached_decode.int8.onnx', path: 'moonshine/cached_decode.int8.onnx', bytes: 45_264_830 },
    { name: 'tokens.txt', path: 'moonshine/tokens.txt', bytes: 436_688 },
  ],
};

export interface Progress { loaded: number; total: number; fromDevice: boolean }

const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;

async function openCache(): Promise<Cache | null> {
  try { return typeof caches !== 'undefined' ? await caches.open(CACHE_NAME) : null; } catch { return null; }
}

async function download(url: string, expected: number, onBytes: (n: number) => void): Promise<Response> {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onBytes(value.length);
  }
  if (expected && Math.abs(got - expected) > 1024 && !res.headers.get('content-encoding')) {
    log('app', `Note: ${url} was ${got} bytes, expected about ${expected}`);
  }
  const blob = new Blob(chunks as BlobPart[], { type: res.headers.get('content-type') ?? 'application/octet-stream' });
  return new Response(blob, { headers: { 'content-type': blob.type, 'x-baro-saved': String(Date.now()) } });
}

/**
 * Returns every file as bytes. `baseUrl` is the folder holding the engine (ends in "/").
 * The engine script itself (the small .js files) is left to the browser's normal cache.
 */
export async function loadModelFiles(baseUrl: string, engine: SherpaEngineName, onProgress: (p: Progress) => void): Promise<Record<string, ArrayBuffer>> {
  const files = MODEL_FILES[engine];
  const t0 = performance.now();
  const cache = await openCache();
  if (!cache) log('app', 'Cache Storage is not available here: the engine will be downloaded on every visit');
  const total = files.reduce((s, f) => s + f.bytes, 0);
  let loaded = 0;
  let fromDevice = true;
  const out: Record<string, ArrayBuffer> = {};
  for (const f of files) {
    const url = new URL(f.path, baseUrl).href;
    let res = cache ? await cache.match(url) : undefined;
    if (res) {
      out[f.name] = await res.arrayBuffer();
      loaded += f.bytes;
      onProgress({ loaded, total, fromDevice });
      continue;
    }
    fromDevice = false;
    const before = loaded;
    res = await download(url, f.bytes, (n) => { loaded += n; onProgress({ loaded: Math.min(loaded, total), total, fromDevice }); });
    loaded = before + f.bytes;
    if (cache) {
      try { await cache.put(url, res.clone()); } catch (e) { log('app', `Could not save ${f.name} on this iPad: ${String(e)}`); }
    }
    out[f.name] = await res.arrayBuffer();
  }
  onProgress({ loaded: total, total, fromDevice });
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  log('app', fromDevice
    ? `Speech engine files read from this iPad's storage in ${secs} s (${mb(total)})`
    : `Speech engine files downloaded in ${secs} s (${mb(total)}) and saved on this iPad`);
  return out;
}

/** True when every file is already saved on this device. */
export async function modelIsSaved(baseUrl: string, engine: SherpaEngineName): Promise<boolean> {
  const cache = await openCache();
  if (!cache) return false;
  for (const f of MODEL_FILES[engine]) if (!(await cache.match(new URL(f.path, baseUrl).href))) return false;
  return true;
}

/* --------------------------------------------- v0.3.9.Test-5: Vosk's model */

/** Size of vosk/vosk-model-small-en-us-0.15.tar.gz, for the progress bar. */
export const VOSK_ARCHIVE_BYTES = 41_205_332;

/** Gives up waiting after `ms`: some storage calls on the iPad can wait forever. */
function settleWithin<T>(p: Promise<T>, ms: number, fallback: T, what: string): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => { log('app', `${what} did not answer within ${ms / 1000} s; carrying on`); resolve(fallback); }, ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); resolve(fallback); });
  });
}

/** True when the Vosk model archive is saved in Cache Storage. Never waits more than 3 s. */
export async function archiveIsSaved(url: string): Promise<boolean> {
  return settleWithin((async () => {
    const cache = await openCache();
    return !!cache && !!(await cache.match(url));
  })(), 3000, false, 'The check for a saved copy');
}

/**
 * Makes sure the Vosk model archive is in Cache Storage, downloading it with a progress bar if
 * it is not. Vosk's own worker then reads it from there. Returns true if it was already saved.
 */
export async function saveArchive(url: string, bytes: number, onProgress: (p: Progress) => void): Promise<boolean> {
  const t0 = performance.now();
  const cache = await settleWithin(openCache(), 5000, null, 'Opening Cache Storage');
  if (cache && await settleWithin(cache.match(url).then((r) => !!r), 5000, false, 'Reading Cache Storage')) {
    onProgress({ loaded: bytes, total: bytes, fromDevice: true });
    return true;
  }
  if (!cache) {
    log('app', 'Cache Storage is not available here: Vosk will download the model itself on every visit');
    return false;
  }
  let loaded = 0;
  const res = await download(url, bytes, (n) => { loaded += n; onProgress({ loaded: Math.min(loaded, bytes), total: bytes, fromDevice: false }); });
  try {
    await cache.put(url, res);
    log('app', `Vosk model downloaded in ${((performance.now() - t0) / 1000).toFixed(1)} s (${mb(bytes)}) and saved on this iPad`);
  } catch (e) {
    log('app', `Could not save the Vosk model on this iPad: ${String(e)}`);
  }
  return false;
}

/** Removes one saved file (a damaged download), so the next try downloads it again. */
export async function forgetSaved(url: string): Promise<void> {
  await settleWithin((async () => { const cache = await openCache(); await cache?.delete(url); })(), 3000, undefined, 'Removing the saved copy');
}

/** Deletes the saved copy, so the next visit downloads it again (for testing). */
export async function deleteSavedModel(): Promise<void> {
  try { await caches.delete(CACHE_NAME); log('app', 'Saved speech engine files deleted from this iPad'); } catch { /* ignore */ }
  // v0.3.9.Test-4 kept Vosk's model in IndexedDB; remove that old copy too. Not waited for,
  // because IndexedDB on the iPad may never answer.
  try { indexedDB.deleteDatabase('/vosk'); } catch { /* ignore */ }
}

/** Logs how much space Safari allows and asks it to keep the files (Safari decides by itself). */
export async function logStorage(): Promise<void> {
  const sm = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!sm) { log('app', 'Storage: navigator.storage not available'); return; }
  try {
    const est = await sm.estimate?.();
    if (est) log('app', `Storage: this site uses ${mb(est.usage ?? 0)} of ${mb(est.quota ?? 0)} allowed`);
  } catch { /* ignore */ }
  try {
    const already = await sm.persisted?.();
    const granted = already ? true : await sm.persist?.();
    log('app', `Storage: keep files permanently ${already ? 'already granted' : granted ? 'granted' : 'not granted (Safari may clear them after 7 days unused)'}`);
  } catch { /* ignore */ }
}
