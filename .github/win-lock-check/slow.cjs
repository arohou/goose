// Preloaded into every node process of the first build with NODE_OPTIONS=--require. It makes the
// real TypeScript compiler (and only it) sit still for SLOW_MS before doing any work, so the test
// can interrupt a build at a point it controls. The lock holder, tsx and pnpm are not slowed.
"use strict";

const target = process.argv[1] || "";
if (/[\\/]typescript[\\/]bin[\\/]tsc(\.js)?$/i.test(target)) {
  const ms = Number(process.env.SLOW_MS) || 30000;
  process.stderr.write(`[slow.cjs] holding tsc, pid ${process.pid}, for ${ms} ms\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  process.stderr.write(`[slow.cjs] released tsc, pid ${process.pid}\n`);
}
