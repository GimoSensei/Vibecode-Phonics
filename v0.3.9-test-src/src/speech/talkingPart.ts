/** The part of a recording with talking in it, plus a quarter of a second either side. */
export function talkingPart(x: Float32Array, rate: number): Float32Array {
  const frame = Math.max(1, Math.round(rate * 0.02));
  const n = Math.floor(x.length / frame);
  if (n < 3) return x;
  const rms = new Float32Array(n);
  let top = 0;
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * frame; i < (f + 1) * frame; i++) sum += x[i]! * x[i]!;
    rms[f] = Math.sqrt(sum / frame);
    if (rms[f]! > top) top = rms[f]!;
  }
  const limit = Math.max(0.003, top * 0.1);
  let first = -1;
  let last = -1;
  for (let f = 0; f < n; f++) if (rms[f]! > limit) { if (first < 0) first = f; last = f; }
  if (first < 0) return x;
  const margin = Math.round(rate * 0.25);
  const a = Math.max(0, first * frame - margin);
  const b = Math.min(x.length, (last + 1) * frame + margin);
  return x.subarray(a, b);
}
