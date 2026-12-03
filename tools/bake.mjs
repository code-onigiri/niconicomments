#!/usr/bin/env node
/**
 * Stage 1 of the offline danmaku compositor.
 *
 * Bakes every comment of a vpos window into a PNG sprite using Chromium and the
 * published library (so glyphs are rasterised exactly like the player), and
 * exports manifest.json for tools/compositor.
 *
 * Usage:
 *   node tools/bake.mjs --data docs/sample/commentdata/3.json --out /tmp/bake/3 \
 *     --from 3722 --to 3732 --frames 3722
 *   node tools/bake.mjs --data big.json --out /tmp/bake/big --from 0 --to 26000 \
 *     --pages 6 --frames none
 *   node tools/compositor/... (Rust) --manifest /tmp/bake/3/manifest.json --frame 3722 --out /tmp/out.png
 *   node tools/pixel-gate.mjs --reference /tmp/bake/3/reference/frame_3722.png \
 *     --candidate /tmp/out.png --diff /tmp/diff.png
 *
 * Environment: BAKE_CHROMIUM may point at a Chromium executable when Playwright's
 * managed browser cannot run on this host.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { normalizeInput } from "./normalize-input.mjs";

const argv = process.argv.slice(2);
const opt = new Map();
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith("--")) opt.set(argv[i].slice(2), argv[i + 1]);
}

const dataPath = opt.get("data");
const outDir = opt.get("out");
const inspect = opt.has("inspect");
const from = opt.has("from") ? Number(opt.get("from")) : Number.NaN;
const to = opt.has("to") ? Number(opt.get("to")) : Number.NaN;
if (
  !dataPath ||
  (!inspect && (!outDir || !Number.isFinite(from) || !Number.isFinite(to)))
) {
  console.error(
    "usage: node tools/bake.mjs --data <comments.json> --out <dir> --from <vpos> --to <vpos> [--frames 3722,3730|none] [--background #000000] [--width 1920] [--height 1080] [--executable <chromium>] [--chunk 100] [--pages 1] [--seed 1] [--sprite-cache <dir>]\n       node tools/bake.mjs --data <comments.json> --inspect [--from <vpos>]",
  );
  process.exit(2);
}
// Glyph rasterisation is one PNG encode per sprite, and Chromium encodes them on
// one thread. `--pages N` therefore runs N bakes that each construct the whole
// library (the layout has to come from the full input) but rasterise only their
// share of the window's comments, then merges the parts in comment order. The
// merged manifest is byte-identical to the single-page one.
const pages = Math.max(1, Math.floor(Number(opt.get("pages") ?? 1)));
// Internal switch of the parent→child handoff; not meant to be passed by hand.
const sliceIndex = opt.has("slice") ? Number(opt.get("slice")) : -1;
const fromVpos = Number.isFinite(from) ? from : 0;
const toVpos = Number.isFinite(to) ? to : fromVpos + 1;
const width = Number(opt.get("width") ?? 1920);
const height = Number(opt.get("height") ?? 1080);
const background = opt.get("background") ?? "#000000";
const chunkSize = Number(opt.get("chunk") ?? 100);
const bundlePath = resolve("dist/bundle.js");
// Stamped into the bake's metadata: anything that reuses a bake's output (sprite
// or segment caches) has to know which library produced it.
const bundleHash = createHash("sha1")
  .update(readFileSync(bundlePath))
  .digest("hex")
  .slice(0, 12);
const frames = (opt.get("frames") ?? "")
  .split(",")
  .filter((v) => v.length > 0)
  .map(Number);
// Optional: pins the layout's tie-breaking randomness (the library draws a random
// column when every row is saturated), so two bakes of the same input compare byte
// for byte. Off by default, which leaves the library's own behaviour untouched.
const seed = opt.has("seed") ? Number(opt.get("seed")) : Number.NaN;
// Optional: a directory of already-rasterised sprites. A sprite is one PNG encode,
// and re-baking after a few new comments is otherwise a full re-rasterise, so the
// cache turns a re-run into the layout plus a link per sprite.
const spriteCache = opt.get("sprite-cache");

const normalized = normalizeInput(JSON.parse(readFileSync(dataPath, "utf8")));
for (const note of normalized.notes) console.error(`注意: ${note}`);
if (normalized.comments.length === 0) {
  console.error(
    "コメントが0件です（入力形式を確認してください。tools/normalize-input.mjs の --selftest で対応形式が見られます）",
  );
  process.exit(1);
}
const dataJson = JSON.stringify(normalized.comments);

if (!inspect) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, "sprites"), { recursive: true });
  mkdirSync(join(outDir, "reference"), { recursive: true });
}

// Parent of a parallel bake: it rasterises nothing itself, so it never opens a
// browser. Each child constructs the library from the whole input (the layout is
// global) and rasterises its share of the window's comments; the parts are then
// merged in comment order so the merged manifest is byte-identical to the one a
// single-page bake writes.
if (pages > 1 && sliceIndex < 0 && !inspect) {
  const childHeapMb = (() => {
    const explicit = process.execArgv
      .find((a) => a.startsWith("--max-old-space-size="))
      ?.split("=")[1];
    const total = explicit
      ? Number(explicit)
      : Math.floor((totalmem() / 1048576) * 0.7);
    return Math.max(512, Math.floor(total / pages));
  })();
  const childArgs = (dir, index) => {
    const args = [
      `--max-old-space-size=${childHeapMb}`,
      process.argv[1],
      "--data",
      dataPath,
      "--out",
      dir,
      "--from",
      String(fromVpos),
      "--to",
      String(toVpos),
      "--width",
      String(width),
      "--height",
      String(height),
      "--background",
      background,
      "--chunk",
      String(chunkSize),
      "--pages",
      String(pages),
      "--slice",
      String(index),
      // Only the first child keeps the run that renders the reference frames.
      "--frames",
      index === 0 ? (opt.get("frames") ?? "") : "none",
    ];
    const executable = opt.get("executable");
    if (executable) args.push("--executable", executable);
    if (Number.isFinite(seed)) args.push("--seed", String(seed));
    if (spriteCache) args.push("--sprite-cache", spriteCache);
    return args;
  };
  const started = performance.now();
  const parts = await Promise.all(
    Array.from(
      { length: pages },
      (_, index) =>
        new Promise((resolvePromise) => {
          const dir = join(outDir, `part_${index}`);
          const child = spawn(process.execPath, childArgs(dir, index), {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => {
            out += d;
          });
          child.stderr.on("data", (d) => {
            err += d;
          });
          child.on("close", (code) =>
            resolvePromise({ index, dir, code, out, err }),
          );
        }),
    ),
  );
  const partsManifests = [];
  const partsMetas = [];
  for (const part of parts) {
    if (part.code !== 0) {
      process.stderr.write(part.err.slice(-2000));
      console.error(
        `エラー: 並列ベイク part_${part.index} が exit ${part.code} で失敗しました`,
      );
      process.exit(1);
    }
    partsManifests.push(
      JSON.parse(readFileSync(join(part.dir, "manifest.json"), "utf8")),
    );
    partsMetas.push(
      JSON.parse(readFileSync(join(part.dir, "bake-meta.json"), "utf8")),
    );
  }

  // Every child lays out the same window from the same input, so everything but
  // the sprites has to agree. A mismatch means the layout is not deterministic
  // and merging would quietly produce a different manifest.
  const head = partsManifests[0];
  for (const [index, part] of partsManifests.entries()) {
    for (const field of [
      "canvas",
      "background",
      "vposRange",
      "scale",
      "config",
      "frames",
    ]) {
      if (JSON.stringify(part[field]) !== JSON.stringify(head[field])) {
        console.error(
          `エラー: part_${index} の ${field} が part_0 と違います（レイアウトが決定的でありません）`,
        );
        process.exit(1);
      }
    }
  }

  // Sprite ids are handed out in first-seen order, exactly like the single-page
  // loop that walks the same comments, so the merged ids (and file names) match.
  const sprites = [];
  const globalIds = new Map();
  const moves = [];
  const comments = [];
  const mergedSpriteKeys = [];
  let pngBytes = 0;
  let bakeCpuMs = 0;
  let spanChecked = 0;
  let spanMismatch = 0;
  let referenceFrames = [];
  for (const [index, part] of partsManifests.entries()) {
    for (let k = 0; k < part.sprites.length; k += 1) {
      const key = part.spriteKeys[k];
      let id = globalIds.get(key);
      if (id === undefined) {
        id = sprites.length;
        globalIds.set(key, id);
        const { w, h, fileW, fileH, padX, padY } = part.sprites[k];
        sprites.push({
          id,
          file: `sprites/${id}.png`,
          w,
          h,
          fileW,
          fileH,
          padX,
          padY,
        });
        const from = join(parts[index].dir, part.sprites[k].file);
        moves.push([from, join(outDir, `sprites/${id}.png`)]);
        pngBytes += statSync(from).size;
      }
    }
    for (const comment of part.comments) {
      const { key, sprite, ...rest } = comment;
      // A comment whose sprite another child baked has no local id here, and a
      // comment whose getTextImage() came back empty never gets one at all.
      const id = sprite < 0 ? undefined : globalIds.get(key);
      comments.push(
        id === undefined
          ? { ...rest, sprite: -1, paddingTop: 0 }
          : { ...rest, sprite: id },
      );
    }
    // A child's stdout is only its stats object (every other message goes to
    // stderr); it is pretty-printed across several lines.
    const childStats = JSON.parse(parts[index].out.trim());
    mergedSpriteKeys.push(...(partsMetas[index].spriteKeys ?? []));
    bakeCpuMs += childStats.bakeMs ?? 0;
    spanChecked += childStats.spanChecked ?? 0;
    spanMismatch += childStats.spanMismatch ?? 0;
    if (index === 0) referenceFrames = childStats.referenceFrames ?? [];
  }
  for (const [from, to] of moves) renameSync(from, to);
  for (const vpos of referenceFrames) {
    const from = join(parts[0].dir, `reference/frame_${vpos}.png`);
    if (existsSync(from)) {
      renameSync(from, join(outDir, `reference/frame_${vpos}.png`));
    }
  }

  const manifest = {
    version: 1,
    canvas: head.canvas,
    background: head.background,
    vposRange: head.vposRange,
    scale: head.scale,
    config: head.config,
    sprites,
    comments,
    frames: head.frames,
  };
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest)}\n`);
  writeFileSync(
    join(outDir, "bake-meta.json"),
    `${JSON.stringify({ bundle: bundleHash, spriteKeys: mergedSpriteKeys })}\n`,
  );
  for (const part of parts) rmSync(part.dir, { recursive: true, force: true });

  const stats = {
    data: dataPath,
    out: outDir,
    range: [fromVpos, toVpos],
    inputFormat: normalized.detected,
    pages,
    commentsInWindow: comments.length,
    commentsWithSprite: comments.filter((c) => c.sprite >= 0).length,
    sprites: sprites.length,
    spritePngBytes: pngBytes,
    spriteTotalPixels: sprites.reduce((sum, s) => sum + s.w * s.h, 0),
    bakeMs: Math.round(performance.now() - started),
    bakeCpuMs: Math.round(bakeCpuMs),
    referenceFrames,
    spanChecked,
    spanMismatch,
    frameStates: head.frames.length,
  };
  console.log(JSON.stringify(stats, null, 1));
  if (spanMismatch > 0) {
    console.error(
      `ERROR: tStart/tEnd replication disagreed with the timeline for ${spanMismatch}/${spanChecked} sampled comments`,
    );
    process.exit(1);
  }
  process.exit(0);
}

const browser = await chromium.launch({
  executablePath:
    opt.get("executable") ?? process.env.BAKE_CHROMIUM ?? undefined,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on("pageerror", (e) => console.error("pageerror:", e.message));
await page.setContent("<!doctype html><meta charset=utf-8><title>bake</title>");
await page.addScriptTag({ path: bundlePath });

/** Constructs the library instance and derives the window's active comments. */
const prepared = await page.evaluate(
  ({ json, fmt, fromVpos, toVpos, w, h, bg, wantInspect, seed }) => {
    const utils = NiconiComments.internal.utils;
    if (seed !== null) {
      // mulberry32: the layout draws a random column when every row is saturated,
      // and pinning it makes `--pages 1` and `--pages N` comparable byte for byte.
      let a = seed >>> 0;
      Math.random = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    document.body.appendChild(canvas);
    const nico = new NiconiComments(canvas, JSON.parse(json), {
      format: fmt,
    });

    // Flatten any CSS colour through a 1x1 canvas (no colour parsing here).
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const pctx = probe.getContext("2d");
    const toRgba = (css) => {
      pctx.clearRect(0, 0, 1, 1);
      pctx.fillStyle = css;
      pctx.fillRect(0, 0, 1, 1);
      return Array.from(pctx.getImageData(0, 0, 1, 1).data);
    };

    // Active comment set for the window: union of timeline[vpos].
    const seen = new Set();
    const comments = [];
    for (let t = fromVpos; t < toVpos; t += 1) {
      const list = nico.timeline[t];
      if (!list) continue;
      for (const c of list) {
        if (seen.has(c)) continue;
        seen.add(c);
        comments.push(c);
      }
    }

    // Per-vpos frame state, taken from the very same helpers the library uses.
    const states = [];
    for (let t = fromVpos; t < toVpos; t += 1) {
      const ban = utils.isBanActive(
        t,
        nico.ctx.nicoScripts,
        nico.ctx.rangeCache,
      );
      const revOwner = ban
        ? false
        : utils.isReverseActive(
            t,
            true,
            nico.ctx.nicoScripts,
            nico.ctx.rangeCache,
          );
      const revViewer = ban
        ? false
        : utils.isReverseActive(
            t,
            false,
            nico.ctx.nicoScripts,
            nico.ctx.rangeCache,
          );
      const last = states[states.length - 1];
      if (
        last &&
        last.ban === ban &&
        last.revOwner === revOwner &&
        last.revViewer === revViewer
      ) {
        last.to = t + 1;
      } else {
        states.push({ from: t, to: t + 1, ban, revOwner, revViewer });
      }
    }

    const config = nico.ctx.config;
    const viewportOffset = nico.ctx.viewport?.offsetX ?? 0;
    const movableSpeed = (c) =>
      (config.commentDrawRange +
        c.comment.width * config.nakaCommentSpeedOffset) /
      (c.comment.long + 100);
    // Match the movable timeline's viewport extension in utils/comment.ts.
    const viewportFrames = (c) => {
      const speed = movableSpeed(c);
      if (viewportOffset <= 0 || !Number.isFinite(speed) || speed <= 0) {
        return 0;
      }
      return Math.min(120 * 100, Math.ceil(viewportOffset / speed));
    };
    // tStart/tEnd replication (utils/comment.ts process*Comment loops) + check.
    const beforeVpos = (c) =>
      Math.round(-288 / ((1632 + c.comment.width) / (c.comment.long + 125))) -
      100;
    const span = (c) => {
      const { vpos, long } = c.comment;
      if (c.loc !== "naka") return { tStart: vpos, tEnd: vpos + long };
      const extension = viewportFrames(c);
      return {
        tStart: vpos + beforeVpos(c) - extension,
        tEnd: vpos + long + 125 + extension,
      };
    };

    let spanChecked = 0;
    let spanMismatch = 0;
    const keys = Object.keys(nico.timeline).map(Number);
    for (const c of comments.slice(0, 200)) {
      const s = span(c);
      let min = Infinity;
      let max = -Infinity;
      for (const k of keys) {
        if (k < s.tStart - 2000 || k > s.tEnd + 2000) continue;
        if (nico.timeline[k].includes(c)) {
          if (k < min) min = k;
          if (k > max) max = k;
        }
      }
      spanChecked += 1;
      if (min !== s.tStart || max !== s.tEnd - 1) spanMismatch += 1;
    }

    let denseVpos = fromVpos;
    let denseCount = -1;
    for (let t = fromVpos; t < toVpos; t += 1) {
      const n = nico.timeline[t]?.length ?? 0;
      if (n > denseCount) {
        denseCount = n;
        denseVpos = t;
      }
    }

    const liveOpacity = utils.getConfig(config.contextFillLiveOpacity, false);
    // The library lays comments out in *config* space (canvasWidth/Height,
    // 1920x1080 by default) and draws them through a renderer scale transform when
    // the canvas is smaller. Sprites are rasterised 1:1 in config space, so the
    // compositor has to apply the same transform: the manifest is emitted in canvas
    // space, with sprite.w/h being the *drawn* size of the config-sized sprite file.
    const scale = h / config.canvasHeight;
    const configScale = {
      x: scale,
      y: scale,
      configWidth: config.canvasWidth,
      configHeight: config.canvasHeight,
    };
    // What actually decides a sprite's pixels: the library's own cache key (style
    // + text) plus the layout-derived size it is rasterised at. The key alone is
    // not enough - the same comment can be drawn at a different char size after
    // the layout shifts, which is a different sprite.
    const rasterKeys = comments.map(
      (c) => `${c.cacheKey}\u0000${c.comment.width}\u0000${c.comment.height}`,
    );
    const entries = comments.map((c) => {
      const s = span(c);
      const isNaka = c.loc === "naka";
      return {
        key: c.cacheKey,
        index: c.index,
        owner: !!c.comment.owner,
        loc: c.loc,
        vpos: c.comment.vpos,
        tStart: s.tStart,
        tEnd: s.tEnd,
        x0:
          (utils.getPosX(c.comment, c.comment.vpos, config, false) +
            viewportOffset) *
          scale,
        vx: isNaka ? movableSpeed(c) * scale : 0,
        w: c.comment.width * configScale.x,
        h: c.comment.height * configScale.y,
        rectY: c.posY * configScale.y,
        paddingTop:
          (typeof c.getTextImageBounds === "function"
            ? c.getTextImageBounds().paddingTop
            : 0) * configScale.y,
        alpha:
          typeof c.comment.opacity === "number"
            ? c.comment.opacity
            : c.comment._live
              ? liveOpacity
              : 1,
        fill: c.comment.fillColor ? toRgba(c.comment.fillColor) : null,
        waku: c.comment.wakuColor ? toRgba(c.comment.wakuColor) : null,
        lineWidth:
          utils.getConfig(config.contextLineWidth, c.comment.flash) *
          configScale.x,
      };
    });

    const inspectStats = wantInspect
      ? (() => {
          let min = Infinity;
          let max = -Infinity;
          let invisible = 0;
          for (const c of nico.comments) {
            if (c.invisible) invisible += 1;
            const v = c.comment.vpos;
            if (Number.isFinite(v)) {
              if (v < min) min = v;
              if (v > max) max = v;
            }
          }
          let densest = fromVpos;
          let densestCount = -1;
          let timelineKeys = 0;
          for (const key of Object.keys(nico.timeline)) {
            const n = nico.timeline[key].length;
            timelineKeys += 1;
            if (n > densestCount) {
              densestCount = n;
              densest = Number(key);
            }
          }
          return {
            totalComments: nico.comments.length,
            invisible,
            vposMin: Number.isFinite(min) ? min : null,
            vposMax: Number.isFinite(max) ? max : null,
            timelineKeys,
            densestVpos: densest,
            densestCount,
            activeAtRequestedVpos: (nico.timeline[fromVpos] ?? []).length,
          };
        })()
      : null;
    window.__bake = { nico, canvas, comments, toRgba, emitted: new Set() };
    return {
      background: toRgba(bg),
      entries,
      rasterKeys,
      states,
      spanChecked,
      spanMismatch,
      denseVpos,
      matchesCommentCount: comments.length,
      inspect: inspectStats,
      configScale,
    };
  },
  {
    json: dataJson,
    fmt: normalized.format,
    wantInspect: inspect,
    fromVpos,
    toVpos,
    w: width,
    h: height,
    bg: background,
    seed: Number.isFinite(seed) ? seed : null,
  },
);

if (inspect) {
  console.log(
    JSON.stringify(
      {
        data: dataPath,
        inputFormat: normalized.detected,
        notes: normalized.notes,
        ...prepared.inspect,
      },
      null,
      1,
    ),
  );
  await browser.close();
  process.exit(0);
}

// Sprite cache: a file is named after everything that decides its pixels (the
// library's key plus the config-space size it is rasterised at), inside a
// directory named after the bundle, so a library update cannot reuse stale
// pixels. `--pages` children share the same cache.
let cacheDir = null;
let cacheKnown = null;
const cacheHash = new Array(prepared.matchesCommentCount).fill(null);
const cachePath = new Array(prepared.matchesCommentCount).fill(null);
if (spriteCache) {
  cacheDir = join(resolve(spriteCache), bundleHash);
  mkdirSync(cacheDir, { recursive: true });
  // One listing instead of a stat per comment: a warm cache has to stay cheap.
  cacheKnown = new Set(readdirSync(cacheDir));
  for (let i = 0; i < prepared.matchesCommentCount; i += 1) {
    const key = prepared.rasterKeys[i];
    if (!key) continue;
    cacheHash[i] = createHash("sha1").update(key).digest("hex").slice(0, 20);
    cachePath[i] = join(cacheDir, `${cacheHash[i]}.png`);
  }
}
const isCached = (index) =>
  cacheHash[index] !== null && cacheKnown.has(`${cacheHash[index]}.png`);

// What each comment is drawn as, hashed. A segment cache needs this to tell
// whether a window's pixels can change: the manifest carries the geometry, but the
// text and style live in the library's own key (plus the size it draws at, which
// moves with the layout).
const spriteKeyHash = prepared.rasterKeys.map((key) =>
  key === null || key === undefined
    ? null
    : createHash("sha1").update(key).digest("hex").slice(0, 16),
);

// Sprites: bake in chunks so no single CDP payload gets huge.
// A `--slice` child rasterises only its share of the window's comments and
// records which comment key each of its local sprite ids belongs to; the parent
// maps them back into the comment order the single-page bake would have used.
const sliceFrom =
  sliceIndex < 0
    ? 0
    : Math.floor((sliceIndex * prepared.matchesCommentCount) / pages);
const sliceTo =
  sliceIndex < 0
    ? prepared.matchesCommentCount
    : Math.floor(((sliceIndex + 1) * prepared.matchesCommentCount) / pages);
const spriteIds = new Map();
const spriteKeys = [];
const sprites = [];
let pngBytes = 0;
const bakeStarted = performance.now();
for (let start = sliceFrom; start < sliceTo; start += chunkSize) {
  const end = Math.min(start + chunkSize, sliceTo);
  // Which of this chunk's comments can be linked from the cache instead of being
  // encoded again. The page still draws them (that is where the padding comes
  // from), it just skips the PNG encode.
  const reuse =
    cacheDir === null
      ? null
      : Array.from({ length: end - start }, (_, k) => isCached(start + k));
  const chunk = await page.evaluate(
    ({ startIndex, endIndex, reuse }) => {
      const { comments, emitted } = window.__bake;
      const out = [];
      for (let i = startIndex; i < endIndex; i += 1) {
        const c = comments[i];
        if (emitted.has(c.cacheKey)) {
          out.push({
            index: i,
            key: c.cacheKey,
            data: null,
            pad: null,
            size: null,
          });
          continue;
        }
        emitted.add(c.cacheKey);
        const image = c.getTextImage();
        if (!image) {
          out.push({
            index: i,
            key: c.cacheKey,
            data: null,
            pad: null,
            size: null,
          });
          continue;
        }
        const pad = image.getImagePadding();
        const size = image.getSize();
        if (reuse?.[i - startIndex]) {
          out.push({
            index: i,
            key: c.cacheKey,
            data: null,
            cached: true,
            pad,
            size,
          });
          continue;
        }
        out.push({
          index: i,
          key: c.cacheKey,
          data: image.canvas.toDataURL("image/png"),
          pad,
          size,
        });
      }
      return out;
    },
    { startIndex: start, endIndex: end, reuse },
  );
  for (const item of chunk) {
    if (item.data === null && item.cached !== true) continue;
    if (!spriteIds.has(item.key)) {
      const id = sprites.length;
      spriteIds.set(item.key, id);
      spriteKeys.push(item.key);
      const file = `sprites/${id}.png`;
      const target = join(outDir, file);
      mkdirSync(dirname(target), { recursive: true });
      if (item.cached === true) {
        try {
          linkSync(cachePath[item.index], target);
        } catch {
          copyFileSync(cachePath[item.index], target);
        }
        pngBytes += statSync(target).size;
      } else {
        const base64 = item.data.slice(item.data.indexOf(",") + 1);
        writeFileSync(target, Buffer.from(base64, "base64"));
        pngBytes += Buffer.byteLength(base64, "base64");
        const hash = cacheHash[item.index];
        if (hash !== null) {
          // A second link in the cache, so throwing the bake directory away does
          // not take the cached copy with it.
          try {
            linkSync(target, join(cacheDir, `${hash}.png`));
          } catch {
            copyFileSync(target, join(cacheDir, `${hash}.png`));
          }
          cacheKnown.add(`${hash}.png`);
        }
      }
      const fileW = item.size.width + item.pad * 2;
      const fileH = item.size.height + item.pad * 2;
      sprites.push({
        id,
        file,
        fileW,
        fileH,
        // Drawn size: the sprite file is config-space, the canvas is not.
        w: fileW * prepared.configScale.x,
        h: fileH * prepared.configScale.y,
        innerW: item.size.width,
        innerH: item.size.height,
        padX: item.pad * prepared.configScale.x,
        padY: item.pad * prepared.configScale.y,
      });
    }
  }
}
const bakeMs = performance.now() - bakeStarted;

const comments = prepared.entries.slice(sliceFrom, sliceTo).map((e) => {
  const id = spriteIds.get(e.key);
  const { key, ...rest } = e;
  if (sliceIndex >= 0) {
    // A child keeps the key: a comment whose sprite another child rasterised
    // has no local id here, and only the key can be mapped back.
    return { ...rest, key, sprite: id === undefined ? -1 : id };
  }
  void key;
  if (id === undefined) return { ...rest, sprite: -1, paddingTop: 0 };
  return { ...rest, sprite: id };
});

// Reference frames rendered by the library itself.
// `--frames none` skips them (the windowed pipeline only needs the manifest).
const wantReference = (opt.get("frames") ?? "") !== "none";
const referenceVpos = !wantReference
  ? []
  : frames.length > 0
    ? frames
    : [prepared.denseVpos];
for (const vpos of referenceVpos) {
  const dataUrl = await page.evaluate(
    ({ t, bg }) => {
      const { nico, canvas, toRgba } = window.__bake;
      nico.drawCanvas(t, true);
      const flat = document.createElement("canvas");
      flat.width = canvas.width;
      flat.height = canvas.height;
      const ctx = flat.getContext("2d");
      const [r, g, b, a] = toRgba(bg);
      ctx.fillStyle = `rgba(${r},${g},${b},${a / 255})`;
      ctx.fillRect(0, 0, flat.width, flat.height);
      ctx.drawImage(canvas, 0, 0);
      return flat.toDataURL("image/png");
    },
    { t: vpos, bg: background },
  );
  writeFileSync(
    join(outDir, `reference/frame_${vpos}.png`),
    Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"),
  );
}

const manifest = {
  version: 1,
  canvas: { width, height },
  background: prepared.background,
  vposRange: { from: fromVpos, to: toVpos },
  scale: { x: prepared.configScale.x, y: prepared.configScale.y },
  config: {
    width: prepared.configScale.configWidth,
    height: prepared.configScale.configHeight,
  },
  sprites: sprites.map(({ id, file, w, h, fileW, fileH, padX, padY }) => ({
    id,
    file,
    w,
    h,
    fileW,
    fileH,
    padX,
    padY,
  })),
  comments,
  frames: prepared.states,
};
// Only a `--slice` child needs it: it is how the parent maps the child's local
// sprite ids back onto the global ones.
if (sliceIndex >= 0) manifest.spriteKeys = spriteKeys;
writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest)}\n`);
writeFileSync(
  join(outDir, "bake-meta.json"),
  `${JSON.stringify({
    bundle: bundleHash,
    spriteKeys: spriteKeyHash.slice(sliceFrom, sliceTo),
  })}\n`,
);

await browser.close();

const stats = {
  data: dataPath,
  out: outDir,
  range: [fromVpos, toVpos],
  inputFormat: normalized.detected,
  commentsInWindow: comments.length,
  commentsWithSprite: comments.filter((c) => c.sprite >= 0).length,
  sprites: sprites.length,
  spritePngBytes: pngBytes,
  spriteTotalPixels: sprites.reduce((sum, s) => sum + s.w * s.h, 0),
  bakeMs: Math.round(bakeMs),
  referenceFrames: referenceVpos,
  spanChecked: prepared.spanChecked,
  spanMismatch: prepared.spanMismatch,
  frameStates: prepared.states.length,
};
console.log(JSON.stringify(stats, null, 1));
if (prepared.spanMismatch > 0) {
  console.error(
    `ERROR: tStart/tEnd replication disagreed with the timeline for ${prepared.spanMismatch}/${prepared.spanChecked} sampled comments`,
  );
  process.exit(1);
}
