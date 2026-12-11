// Removes the bundled ".data" preload from the sherpa-onnx web glue: the model files are
// written into the in-memory file system by Baro instead (from the iPad's Cache Storage).
import { readFileSync, writeFileSync } from 'node:fs';
const [src, out] = process.argv.slice(2);
let js = readFileSync(src, 'utf8');
const start = js.indexOf('if(!Module.expectedDataFileDownloads)');
const marker = js.indexOf('loadPackage({"files"');
const end = js.indexOf('})();', marker) + '})();'.length;
if (start < 0 || marker < 0 || end < marker) throw new Error('preload block not found');
js = js.slice(0, start) + '/* Baro: bundled .data preload removed */' + js.slice(end);
if (js.includes('loadPackage(')) throw new Error('loadPackage still present');
writeFileSync(out, js);
console.log('patched', src.length ?? 0, '->', js.length);
