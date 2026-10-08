#!/usr/bin/env node
// Pixel gate: compare a baked reference frame against a candidate render.
//
//   node tools/pixel-gate.mjs --reference a.png --candidate b.png \
//     [--diff out.png] [--threshold 0.1] [--selftest]
//
// pixelmatch gives a perceptual pass/fail count; the extra RGBA metrics are a
// strict, blend-agnostic truth check on the same two straight-alpha buffers.
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const CHANNELS = 4; // RGBA, straight (non-premultiplied), 8-bit sRGB

/**
 * @param {{width:number,height:number,data:Uint8Array}} a
 * @param {{width:number,height:number,data:Uint8Array}} b
 * @param {{threshold?:number, diff?:boolean}} [opts]
 * @returns {object} metrics plus `diffImage` when opts.diff is set
 */
export function comparePngs(a, b, opts = {}) {
  const { threshold = 0.1, diff = false } = opts;
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(
      `dimension mismatch: ${a.width}x${a.height} vs ${b.width}x${b.height}`,
    );
  }
  const { width, height } = a;
  const pixels = width * height;
  const A = a.data;
  const B = b.data;

  let diffGe8 = 0;
  let diffGe64 = 0;
  let alphaDiffPixels = 0;
  let maxDelta = 0;
  let sumDelta = 0;
  const perChannelMaxDelta = [0, 0, 0, 0];

  for (let p = 0; p < pixels; p++) {
    const i = p * CHANNELS;
    let pixelMax = 0;
    let alphaDelta = 0;
    for (let c = 0; c < CHANNELS; c++) {
      const d = Math.abs(A[i + c] - B[i + c]);
      sumDelta += d;
      if (d > perChannelMaxDelta[c]) perChannelMaxDelta[c] = d;
      if (d > pixelMax) pixelMax = d;
      if (c === 3) alphaDelta = d;
    }
    if (pixelMax >= 8) diffGe8++;
    if (pixelMax >= 64) diffGe64++;
    if (alphaDelta >= 8) alphaDiffPixels++;
    if (pixelMax > maxDelta) maxDelta = pixelMax;
  }

  let diffImage = null;
  let diffTarget;
  if (diff) {
    diffImage = new PNG({ width, height });
    diffTarget = diffImage.data;
  }

  const pixelmatchDiff = pixelmatch(A, B, diffTarget, width, height, {
    threshold,
    includeAA: false,
    diffMask: false,
    diffColor: [255, 0, 0], // opaque red reads clearly on both light and dark frames
    aaColor: [255, 255, 0],
  });

  return {
    width,
    height,
    pixelmatchDiff,
    pixelmatchRatio: pixelmatchDiff / pixels,
    diffGe8,
    diffGe64,
    // "same" = every channel within the strict <8 tolerance
    samePixelRatio: (pixels - diffGe8) / pixels,
    maxDelta,
    meanDelta: sumDelta / (pixels * CHANNELS),
    alphaDiffPixels,
    perChannelMaxDelta,
    diffImage,
  };
}

export function stripDiff(metrics) {
  const { diffImage, ...rest } = metrics;
  return rest;
}

function loadPng(file) {
  return PNG.sync.read(readFileSync(file));
}

function fail(message, code = 1) {
  console.error(`pixel-gate: ${message}`);
  process.exit(code);
}

function usage() {
  fail(
    "usage: node tools/pixel-gate.mjs --reference <a.png> --candidate <b.png> " +
      "[--diff <out.png>] [--threshold 0.1] [--selftest]",
    2,
  );
}

export function parseArgs(argv) {
  const opts = { threshold: 0.1, selftest: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--selftest") {
      opts.selftest = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    switch (key) {
      case "--reference":
        opts.reference = value;
        break;
      case "--candidate":
        opts.candidate = value;
        break;
      case "--diff":
        opts.diff = value;
        break;
      case "--threshold":
        opts.threshold = Number(value);
        break;
      default:
        usage();
    }
    if (value === undefined) usage();
  }
  return opts;
}

function makeCanvas(width, height, fill) {
  const png = new PNG({ width, height });
  for (let p = 0; p < width * height; p++) {
    const i = p * CHANNELS;
    png.data[i] = fill[0];
    png.data[i + 1] = fill[1];
    png.data[i + 2] = fill[2];
    png.data[i + 3] = fill[3];
  }
  return png;
}

function assert(cond, label, failures) {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (!cond) failures.push(label);
}

function selftest() {
  const failures = [];
  console.log("pixel-gate selftest");

  // 1. identical images
  const base = makeCanvas(16, 16, [10, 20, 30, 255]);
  const same = makeCanvas(16, 16, [10, 20, 30, 255]);
  const m1 = comparePngs(base, same, { threshold: 0.1 });
  assert(m1.pixelmatchDiff === 0, "identical: pixelmatchDiff == 0", failures);
  assert(m1.diffGe8 === 0, "identical: diffGe8 == 0", failures);
  assert(m1.diffGe64 === 0, "identical: diffGe64 == 0", failures);
  assert(m1.maxDelta === 0, "identical: maxDelta == 0", failures);
  assert(m1.meanDelta === 0, "identical: meanDelta == 0", failures);
  assert(m1.samePixelRatio === 1, "identical: samePixelRatio == 1", failures);

  // 2. exactly one changed pixel (R +100) in a 16x16 image
  const one = makeCanvas(16, 16, [10, 20, 30, 255]);
  one.data[5 * CHANNELS] += 100; // pixel index 5, red channel
  const m2 = comparePngs(base, one, { threshold: 0.1 });
  assert(m2.diffGe8 === 1, "one pixel: diffGe8 == 1", failures);
  assert(m2.diffGe64 === 1, "one pixel: diffGe64 == 1", failures);
  assert(m2.maxDelta === 100, "one pixel: maxDelta == 100", failures);
  assert(
    m2.perChannelMaxDelta[0] === 100 &&
      m2.perChannelMaxDelta[1] === 0 &&
      m2.perChannelMaxDelta[2] === 0 &&
      m2.perChannelMaxDelta[3] === 0,
    "one pixel: perChannelMaxDelta == [100,0,0,0]",
    failures,
  );
  assert(
    m2.meanDelta === 100 / (16 * 16 * 4),
    "one pixel: meanDelta == 100/1024",
    failures,
  );

  // 3. alpha-only change is counted in alphaDiffPixels
  const alpha = makeCanvas(16, 16, [10, 20, 30, 255]);
  alpha.data[7 * CHANNELS + 3] = 100; // pixel index 7, alpha 255 -> 100
  const m3 = comparePngs(base, alpha, { threshold: 0.1 });
  assert(
    m3.alphaDiffPixels === 1,
    "alpha-only: alphaDiffPixels == 1",
    failures,
  );
  assert(m3.diffGe8 === 1, "alpha-only: diffGe8 == 1", failures);
  assert(m3.maxDelta === 155, "alpha-only: maxDelta == 155", failures);
  assert(
    m3.perChannelMaxDelta[0] === 0 &&
      m3.perChannelMaxDelta[1] === 0 &&
      m3.perChannelMaxDelta[2] === 0 &&
      m3.perChannelMaxDelta[3] === 155,
    "alpha-only: perChannelMaxDelta == [0,0,0,155]",
    failures,
  );

  // 4. dimension mismatch must fail loudly
  let threw = false;
  try {
    comparePngs(base, makeCanvas(8, 8, [0, 0, 0, 0]), {});
  } catch (err) {
    threw = /dimension mismatch/.test(String(err.message));
  }
  assert(threw, "mismatched dimensions throw", failures);

  if (failures.length > 0) {
    console.error(
      `selftest FAILED (${failures.length}): ${failures.join("; ")}`,
    );
    process.exit(1);
  }
  console.log("selftest OK (4 checks, 16 assertions)");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selftest) {
    selftest();
    return;
  }
  if (!opts.reference || !opts.candidate) usage();
  if (!Number.isFinite(opts.threshold)) fail("--threshold must be a number", 2);

  let metrics;
  try {
    const ref = loadPng(opts.reference);
    const cand = loadPng(opts.candidate);
    metrics = comparePngs(ref, cand, {
      threshold: opts.threshold,
      diff: Boolean(opts.diff),
    });
  } catch (err) {
    fail(err.message);
  }

  if (opts.diff) {
    writeFileSync(opts.diff, PNG.sync.write(metrics.diffImage));
  }
  console.log(JSON.stringify(stripDiff(metrics)));
}

main();
