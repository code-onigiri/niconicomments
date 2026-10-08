#!/usr/bin/env node
/**
 * Whole-video offline danmaku compositing (single layout, parallel encode).
 *
 * Two facts force this shape:
 *  1. A full video's sprites are ~25 GB RGBA, and the compositor uploads every
 *     sprite in its manifest, so one manifest cannot cover a whole video.
 *  2. The library resolves comment positions once per instance and falls back to
 *     Math.random() when a saturated frame runs out of room (src/utils/comment.ts),
 *     so two independent instances do NOT agree on those frames. Baking each
 *     window separately would therefore make comment positions jump at window
 *     boundaries.
 *
 * So: bake the whole video ONCE (tools/bake.mjs, one library instance = one
 * deterministic layout), then split that manifest per vpos window for the
 * compositor. Windows are independent, which is also the parallelism axis.
 *
 * Usage:
 *   node tools/encode-windowed.mjs --manifest /tmp/bake/full/manifest.json \
 *     --input video.mp4 --output out.mp4 --fps 60 \
 *     [--window 1800] [--jobs 4] [--mem-budget-gb 既定:RAMの70%] [--sprite-budget-gb 0.75] [--inflight 3] [--overlay] [--rebake] \
 *     [--work dir] [--keep] [--frames N]
 *
 *   # convenience: bake first when only the comment data is given
 *   node tools/encode-windowed.mjs --data docs/sample/commentdata/3.json \
 *     --bake-dir /tmp/bake/full --input video.mp4 --output out.mp4 --fps 60
 *
 * Environment: BAKE_CHROMIUM (Chromium executable for --data), FFMPEG, FFPROBE,
 * COMPOSITOR (compositor binary path).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, totalmem } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const argv = process.argv.slice(2);
const opt = new Map();
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith("--")) opt.set(argv[i].slice(2), argv[i + 1]);
}
const input = opt.get("input");
const output = opt.get("output");
const fpsRequested = opt.has("fps") ? Number(opt.get("fps")) : null;
if (
  !input ||
  !output ||
  (fpsRequested !== null && !Number.isFinite(fpsRequested))
) {
  console.error(
    "usage: node tools/encode-windowed.mjs (--manifest m.json | --data comments.json --bake-dir dir) --input video.mp4 --output out.mp4 --fps n (既定: 動画のfps) [--window 1800] [--jobs 4] [--mem-budget-gb 10] [--inflight 3] [--overlay] [--keep]",
  );
  process.exit(2);
}
let windowFrames = Number(opt.get("window") ?? 1800);
const jobs = Number(opt.get("jobs") ?? 4);
// Default budget: 70% of the machine memory (an explicit --mem-budget-gb is
// still capped by that same ceiling below).
const memBudgetGb = Number(
  opt.get("mem-budget-gb") ?? (totalmem() / 1024 ** 3) * 0.7,
);
const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
const ffprobe = process.env.FFPROBE ?? "ffprobe";
const compositor =
  process.env.COMPOSITOR ??
  resolve("tools/compositor/target/release/compositor");
const workDir = opt.get("work") ?? `/tmp/nico-window-${process.pid}`;
const overlay = argv.includes("--overlay");

const run = (cmd, args) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", rejectPromise);
    child.on("close", (code) =>
      code === 0
        ? resolvePromise({ out, err })
        : rejectPromise(
            new Error(`${cmd} exited ${code}\n${err.slice(-3000)}`),
          ),
    );
  });

const lastJson = (out) => JSON.parse(out.trim().split("\n").at(-1));

/** Frame count and frame rate come from the video itself: vpos, seek, duration
 *  and the encoder rate are all derived from them, so guessing a rate (or letting
 *  the caller pick one that disagrees with the file) breaks the mapping. */
const probeVideo = async () => {
  const { out } = await run(ffprobe, [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=nb_frames,duration,r_frame_rate,width,height",
    "-of",
    "json",
    input,
  ]);
  const stream = JSON.parse(out).streams?.[0] ?? {};
  const [num, den] = String(stream.r_frame_rate ?? "0/1")
    .split("/")
    .map(Number);
  const videoFps = den ? num / den : (fpsRequested ?? 60);
  const frames = opt.has("frames")
    ? Number(opt.get("frames"))
    : stream.nb_frames && stream.nb_frames !== "N/A"
      ? Number(stream.nb_frames)
      : Math.round(Number(stream.duration) * videoFps);
  return {
    frames,
    videoFps,
    width: stream.width,
    height: stream.height,
    duration: Number(stream.duration),
  };
};

/** Runs `items` through `worker` with `limit` in flight, preserving order. */
const pool = async (items, limit, worker) => {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await worker(items[i], i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane),
  );
  return results;
};

rmSync(workDir, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });

let manifestPath = opt.get("manifest");
if (!manifestPath) {
  const data = opt.get("data");
  const bakeDir = opt.get("bake-dir");
  if (!data || !bakeDir) {
    console.error("need --manifest, or both --data and --bake-dir");
    process.exit(2);
  }
  const probe = await probeVideo();
  const total = probe.frames;
  // Rasterising the sprites is one PNG encode per sprite on one thread, so split
  // it over a few Chromium processes by default. The merged manifest is the same
  // one a single-page bake writes, so `--pages` is not part of the reuse key
  // (changing it can reuse an existing bake), while `--seed` is: it moves the
  // layout's saturated-row tie-break.
  const pages = Math.max(
    1,
    Math.floor(
      Number(opt.get("pages") ?? Math.min(3, Math.max(1, cpus().length - 2))),
    ),
  );
  // The library picks a random column when every row is saturated, so without a
  // pinned seed every re-bake moves comments around and nothing downstream can be
  // reused (and a bake whose inputs changed would look different for no visible
  // reason). The pipeline therefore pins it; --seed 0 keeps the library's own
  // randomness.
  const seed = String(opt.get("seed") ?? 1);
  const useSeed = seed !== "0";
  const bakeArgs = [
    resolve("tools/bake.mjs"),
    "--data",
    data,
    "--out",
    bakeDir,
    "--from",
    "0",
    "--to",
    String((total * 100) / probe.videoFps),
    "--frames",
    "none",
    "--width",
    String(probe.width),
    "--height",
    String(probe.height),
    "--pages",
    String(pages),
  ];
  if (useSeed) bakeArgs.push("--seed", seed);
  const spriteCache = opt.get("sprite-cache");
  if (spriteCache) bakeArgs.push("--sprite-cache", spriteCache);
  // The bake only depends on the comment data, the canvas and the vpos range, so
  // a matching bake from an earlier run can be reused as-is: that is minutes saved
  // whenever only the encode settings change. --rebake forces a fresh one.
  const dataStat = statSync(data);
  const bakeInputs = {
    data: resolve(data),
    size: dataStat.size,
    mtimeMs: dataStat.mtimeMs,
    from: "0",
    to: String((total * 100) / probe.videoFps),
    width: String(probe.width),
    height: String(probe.height),
    frames: "none",
    seed: useSeed ? seed : null,
  };
  const markerPath = join(bakeDir, "bake-inputs.json");
  const reusable =
    !opt.has("rebake") &&
    existsSync(join(bakeDir, "manifest.json")) &&
    (() => {
      try {
        return (
          JSON.stringify(
            JSON.parse(readFileSync(markerPath, "utf8")).inputs,
          ) === JSON.stringify(bakeInputs)
        );
      } catch {
        return false;
      }
    })();
  if (reusable) {
    console.error(
      `bake を再利用します（前回と同じ入力: ${basename(data)} / canvas ${probe.width}x${probe.height} / ${total}フレーム）。焼き直すには --rebake`,
    );
  } else {
    console.error(
      `baking the whole video once (${total} frames, canvas ${probe.width}x${probe.height}, ${pages} pages)…`,
    );
    const t = performance.now();
    await run(process.execPath, bakeArgs);
    console.error(`bake wall ${Math.round(performance.now() - t)}ms`);
    writeFileSync(
      markerPath,
      `${JSON.stringify({ inputs: bakeInputs, at: new Date().toISOString() }, null, 1)}\n`,
    );
  }
  manifestPath = join(bakeDir, "manifest.json");
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const videoInfo = await probeVideo();
if (
  manifest.canvas.width !== videoInfo.width ||
  manifest.canvas.height !== videoInfo.height
) {
  const message = `manifest のキャンバス ${manifest.canvas.width}x${manifest.canvas.height} と動画 ${videoInfo.width}x${videoInfo.height} が違います`;
  if (overlay) {
    // ffmpeg's overlay composites at 0:0 with no scaling, so a mismatch shows the
    // top-left corner of the comment layer and nothing else.
    console.error(
      `エラー: ${message}。--overlay は1:1で重ねるため、動画サイズでベイクし直してください（--data を渡せば自動でそのサイズで焼きます）`,
    );
    process.exit(1);
  }
  console.error(
    `注意: ${message}（映像はキャンバスに合わせて拡大縮小されます）`,
  );
}
const manifestDir = dirname(resolve(manifestPath));
const video = await probeVideo();
const totalFrames = video.frames;
const fps = video.videoFps;
if (fpsRequested !== null && Math.abs(fpsRequested - fps) > 1e-6) {
  console.error(
    `注意: 動画は ${fps}fps です（${video.width}x${video.height}, ${totalFrames}フレーム, ${video.duration.toFixed(1)}秒）。--fps ${fpsRequested} は時間軸がずれるため使わず、動画のfpsで合成します`,
  );
}
const fromVpos = manifest.vposRange.from;

// Every sprite of a window is resident while that window is composited, so one
// window has to fit the budget: window frames × sprite bytes per frame. The
// average over the manifest is close enough to stay safe, and anything that
// still sticks out is reported after the split. The budget itself is also
// capped at 70% of the machine memory, which leaves the rest to Chromium,
// ffmpeg and the OS.
const effectiveBudgetGb = Math.min(
  memBudgetGb,
  Math.max(0.5, (totalmem() / 1024 ** 3) * 0.7),
);
const budgetBytes = effectiveBudgetGb * 1024 ** 3;
// One window's sprites are uploaded as a single texture array, so a window that
// is too large for the GPU takes the driver (and the whole run) down with it —
// 4.75GB per window did exactly that on an Intel Iris Xe (integrated, shares
// system RAM). Keep one window inside a GPU-friendly size as well.
const spriteBudgetGb = Number(opt.get("sprite-budget-gb") ?? 0.75);
const windowCapBytes = Math.min(budgetBytes, spriteBudgetGb * 1024 ** 3);
const manifestFrames = Math.max(
  1,
  Math.round(((manifest.vposRange.to - manifest.vposRange.from) * fps) / 100),
);
const spriteBytesPerFrame = Math.max(
  1,
  manifest.sprites.reduce((sum, s) => sum + s.w * s.h * 4, 0) / manifestFrames,
);
const maxWindowFrames = Math.max(
  1,
  Math.floor(windowCapBytes / spriteBytesPerFrame),
);
if (windowFrames > maxWindowFrames) {
  console.error(
    `注意: 1ウィンドウのスプライトは約 ${(spriteBytesPerFrame / 1048576).toFixed(1)}MB/フレーム × ${windowFrames}フレーム = ${((windowFrames * spriteBytesPerFrame) / 1024 ** 3).toFixed(1)}GB で上限 ${(windowCapBytes / 1024 ** 3).toFixed(1)}GB を超えるため、--window を ${maxWindowFrames} に下げます（GPUが扱える1ウィンドウの上限です。--sprite-budget-gb で変更可）`,
  );
  windowFrames = maxWindowFrames;
}

const windowList = [];
for (let start = 0; start < totalFrames; start += windowFrames) {
  const count = Math.min(windowFrames, totalFrames - start);
  windowList.push({
    index: windowList.length,
    start,
    count,
    vposFrom: fromVpos + (start * 100) / fps,
    vposTo: fromVpos + ((start + count) * 100) / fps,
    seek: start / fps,
    duration: count / fps,
  });
}

console.log(
  JSON.stringify({
    manifest: manifestPath,
    input,
    output,
    totalFrames,
    fps,
    videoFps: video.videoFps,
    video: {
      width: video.width,
      height: video.height,
      duration: video.duration,
    },
    windows: windowList.length,
    windowFrames,
    jobs,
    memBudgetGb,
    effectiveBudgetGb: Number(effectiveBudgetGb.toFixed(2)),
    windowCapGb: Number((windowCapBytes / 1024 ** 3).toFixed(2)),
    overlay,
  }),
);

const started = performance.now();

// A window's segment is a pure function of what it draws (the geometry plus what
// each comment is drawn as), of the video, and of the two binaries, so an
// unchanged window can reuse the mp4 it produced last time. bake-meta.json
// carries the per-comment raster key - without it a comment whose text changed
// inside the same box would look unchanged.
const segmentCache = opt.get("segment-cache")
  ? resolve(opt.get("segment-cache"))
  : null;
let segmentBase = null;
let metaSpriteKeys = null;
if (segmentCache) {
  const metaPath = join(manifestDir, "bake-meta.json");
  if (!existsSync(metaPath)) {
    console.error(
      "注意: bake-meta.json が無いので --segment-cache は使いません（ベイクを現行版の bake.mjs で焼き直してください）",
    );
  } else {
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    const compositorStat = statSync(compositor);
    const inputStat = statSync(input);
    metaSpriteKeys = meta.spriteKeys ?? null;
    if (metaSpriteKeys === null) {
      console.error(
        "注意: bake-meta.json に spriteKeys がないため --segment-cache は使いません",
      );
    } else {
      mkdirSync(segmentCache, { recursive: true });
      segmentBase = JSON.stringify({
        version: 1,
        bundle: meta.bundle ?? null,
        compositor: [compositorStat.size, compositorStat.mtimeMs],
        video: [resolve(input), inputStat.size, inputStat.mtimeMs],
        overlay,
        windowFrames,
        totalFrames,
        fps,
        canvas: manifest.canvas,
      });
    }
  }
}

// Split the single-layout manifest per window (sprite ids are preserved, so the
// compositor's id → slot lookup stays valid; only the referenced subset ships).
let splitComments = 0;
let splitSprites = 0;
for (const w of windowList) {
  const commentIndexes = [];
  const comments = [];
  for (const [i, c] of manifest.comments.entries()) {
    if (c.tStart < w.vposTo && c.tEnd > w.vposFrom) {
      comments.push(c);
      commentIndexes.push(i);
    }
  }
  const needed = new Set(
    comments.filter((c) => c.sprite >= 0).map((c) => c.sprite),
  );
  const sprites = manifest.sprites
    .filter((s) => needed.has(s.id))
    .map((s) => ({
      ...s,
      file: isAbsolute(s.file) ? s.file : resolve(manifestDir, s.file),
    }));
  const frames = manifest.frames
    .filter((f) => f.from < w.vposTo && f.to > w.vposFrom)
    .map((f) => ({
      ...f,
      from: Math.max(f.from, w.vposFrom),
      to: Math.min(f.to, w.vposTo),
    }));
  const dir = join(workDir, `win_${String(w.index).padStart(4, "0")}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      version: manifest.version,
      canvas: manifest.canvas,
      background: manifest.background,
      vposRange: { from: w.vposFrom, to: w.vposTo },
      sprites,
      comments,
      frames,
    }),
  );
  w.dir = dir;
  w.commentCount = comments.length;
  w.spriteCount = sprites.length;
  w.spriteBytes = sprites.reduce((sum, s) => sum + s.w * s.h * 4, 0);
  splitComments += comments.length;
  splitSprites += sprites.length;
  if (segmentBase !== null) {
    // Keyed by what each comment is drawn as, not by sprite ids: adding one comment
    // renumbers the sprites after it, which says nothing about this window.
    const spriteById = new Map(sprites.map((s) => [s.id, s]));
    const key = createHash("sha256")
      .update(segmentBase)
      .update(
        JSON.stringify({
          vposRange: { from: w.vposFrom, to: w.vposTo },
          background: manifest.background,
          comments: comments.map((c, k) => {
            const s = c.sprite < 0 ? null : spriteById.get(c.sprite);
            return {
              ...c,
              sprite: undefined,
              spriteKey: metaSpriteKeys[commentIndexes[k]] ?? null,
              spriteBox: s
                ? [s.fileW, s.fileH, s.padX, s.padY, s.w, s.h]
                : null,
            };
          }),
          frames,
        }),
      )
      .digest("hex")
      .slice(0, 24);
    w.segmentFile = join(segmentCache, `${key}.mp4`);
    w.reused = existsSync(w.segmentFile);
  }
}
const splitWallMs = performance.now() - started;

const worstWindowBytes = windowList.reduce(
  (max, w) => Math.max(max, w.spriteBytes ?? 0),
  0,
);
if (worstWindowBytes > windowCapBytes) {
  console.error(
    `注意: 1ウィンドウのスプライトが ${(worstWindowBytes / 1024 ** 3).toFixed(2)}GB と上限 ${(windowCapBytes / 1024 ** 3).toFixed(1)}GB を超えています（コメント量が偏っています）。--window を下げるか --sprite-budget-gb を増やしてください`,
  );
}

// Encode windows in parallel, capped by the sprite memory each one uploads.
let inFlightBytes = 0;
const waiters = [];
const acquire = async (bytes) => {
  // A window bigger than the whole budget has to run on its own: waiting for the
  // others to drain is the best that can be done (the warning above says how to
  // avoid that case entirely).
  const need = bytes > budgetBytes ? budgetBytes : bytes;
  while (inFlightBytes + need > budgetBytes && inFlightBytes > 0) {
    await new Promise((r) => waiters.push(r));
  }
  inFlightBytes += bytes;
};
const release = (bytes) => {
  inFlightBytes = Math.max(0, inFlightBytes - bytes);
  for (const r of waiters.splice(0)) r();
};

const encodeStarted = performance.now();
let done = 0;
const encoded = await pool(windowList, jobs, async (w) => {
  await acquire(w.spriteBytes);
  try {
    if (w.reused) {
      done += 1;
      console.error(
        `encode ${done}/${windowList.length} window=${w.index} frames=${w.count} 再利用（同じ内容の窓）`,
      );
      return { ...w, segment: w.segmentFile, encode: { frames: w.count } };
    }
    // A cache target is written through a temporary name: a segment that was cut
    // short must never be picked up later as a finished one. It has to keep the
    // .mp4 extension - that is how ffmpeg picks the muxer.
    const seg = w.segmentFile
      ? `${w.segmentFile}.part-${process.pid}.mp4`
      : join(workDir, `seg_${String(w.index).padStart(4, "0")}.mp4`);
    const args = [
      "--manifest",
      join(w.dir, "manifest.json"),
      "--from",
      String(w.vposFrom),
      "--to",
      String(w.vposTo),
      "--fps",
      String(fps),
      "--frames",
      String(w.count),
      "--seek",
      w.seek.toFixed(6),
      "--duration",
      w.duration.toFixed(6),
      "--encode",
      "--input",
      input,
      "--output",
      seg,
    ];
    if (opt.get("inflight")) args.push("--inflight", opt.get("inflight"));
    if (overlay) args.push("--overlay");
    const { out } = await run(compositor, args);
    if (w.segmentFile) renameSync(seg, w.segmentFile);
    const stats = lastJson(out);
    done += 1;
    console.error(
      `encode ${done}/${windowList.length} window=${w.index} frames=${stats.frames} fps=${(1000 / stats.perFrameMs.avg).toFixed(1)} spriteGB=${(w.spriteBytes / 1024 ** 3).toFixed(2)}`,
    );
    return { ...w, segment: w.segmentFile ?? seg, encode: stats };
  } finally {
    release(w.spriteBytes);
  }
});
const encodeWallMs = performance.now() - encodeStarted;

const listPath = join(workDir, "concat.txt");
writeFileSync(
  listPath,
  `${encoded.map((w) => `file '${w.segment.replace(/'/g, "'\\''")}'`).join("\n")}\n`,
);
await run(ffmpeg, [
  "-v",
  "error",
  "-y",
  "-f",
  "concat",
  "-safe",
  "0",
  "-i",
  listPath,
  "-c",
  "copy",
  output,
]);

// The compositor decodes video only, so the encoded result has no audio: copy the
// source's first audio stream back in (no re-encode).
const audioProbe = await run(ffprobe, [
  "-v",
  "error",
  "-select_streams",
  "a:0",
  "-show_entries",
  "stream=codec_type",
  "-of",
  "csv=p=0",
  input,
]);
const hasAudio = audioProbe.out.trim().length > 0;
if (hasAudio) {
  const muxed = join(workDir, "with-audio.mp4");
  await run(ffmpeg, [
    "-v",
    "error",
    "-y",
    "-i",
    output,
    "-i",
    input,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c",
    "copy",
    muxed,
  ]);
  renameSync(muxed, output);
  console.error(
    "音声を入力からコピーしました（再エンコードなし。映像の長さは変えません）",
  );
} else {
  console.error("注意: 入力動画に音声ストリームがありません（無音で出力）");
}

const { out: probeOut } = await run(ffprobe, [
  "-v",
  "error",
  "-count_frames",
  "-select_streams",
  "v:0",
  "-show_entries",
  "stream=nb_read_frames,width,height,r_frame_rate",
  "-of",
  "json",
  output,
]);
const outStream = JSON.parse(probeOut).streams?.[0] ?? {};
const framesRendered = encoded.reduce((sum, w) => sum + w.encode.frames, 0);
const totalWallMs = performance.now() - started;

console.log(
  JSON.stringify({
    totalFrames,
    framesRendered,
    canvas: { width: manifest.canvas.width, height: manifest.canvas.height },
    videoSize: { width: videoInfo.width, height: videoInfo.height },
    audio: hasAudio,
    outputFrameCount: Number(outStream.nb_read_frames),
    frameCountOk: Number(outStream.nb_read_frames) === totalFrames,
    outputBytes: readFileSync(output).length,
    splitWallMs: Math.round(splitWallMs),
    encodeWallMs: Math.round(encodeWallMs),
    totalWallMs: Math.round(totalWallMs),
    encodeAggregateFps:
      encodeWallMs > 1
        ? +((1000 * framesRendered) / encodeWallMs).toFixed(2)
        : null,
    overallAggregateFps: +((1000 * framesRendered) / totalWallMs).toFixed(2),
    splitCommentRefs: splitComments,
    splitSpriteRefs: splitSprites,
    reusedWindows: encoded.filter((w) => w.reused === true).length,
    perWindow: encoded.map((w) => ({
      index: w.index,
      frames: w.encode.frames,
      comments: w.commentCount,
      sprites: w.spriteCount,
      spriteRawGb: +(w.spriteBytes / 1024 ** 3).toFixed(2),
      reused: w.reused === true,
      fps: w.encode.perFrameMs
        ? +(1000 / w.encode.perFrameMs.avg).toFixed(1)
        : null,
      phaseMs: w.encode.phaseMs ?? null,
    })),
  }),
);
if (!opt.get("keep")) rmSync(workDir, { recursive: true, force: true });
