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
 *   node tools/compositor/... (Rust) --manifest /tmp/bake/3/manifest.json --frame 3722 --out /tmp/out.png
 *   node tools/pixel-gate.mjs --reference /tmp/bake/3/reference/frame_3722.png \
 *     --candidate /tmp/out.png --diff /tmp/diff.png
 *
 * Environment: BAKE_CHROMIUM may point at a Chromium executable when Playwright's
 * managed browser cannot run on this host.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    "usage: node tools/bake.mjs --data <comments.json> --out <dir> --from <vpos> --to <vpos> [--frames 3722,3730|none] [--background #000000] [--width 1920] [--height 1080] [--executable <chromium>] [--chunk 100]\n       node tools/bake.mjs --data <comments.json> --inspect [--from <vpos>]",
  );
  process.exit(2);
}
const fromVpos = Number.isFinite(from) ? from : 0;
const toVpos = Number.isFinite(to) ? to : fromVpos + 1;
const width = Number(opt.get("width") ?? 1920);
const height = Number(opt.get("height") ?? 1080);
const background = opt.get("background") ?? "#000000";
const chunkSize = Number(opt.get("chunk") ?? 100);
const bundlePath = resolve("dist/bundle.js");
const frames = (opt.get("frames") ?? "")
  .split(",")
  .filter((v) => v.length > 0)
  .map(Number);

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
  ({ json, fmt, fromVpos, toVpos, w, h, bg, wantInspect }) => {
    const utils = NiconiComments.internal.utils;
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

    // tStart/tEnd replication (utils/comment.ts process*Comment loops) + check.
    const beforeVpos = (c) =>
      Math.round(-288 / ((1632 + c.comment.width) / (c.comment.long + 125))) -
      100;
    const span = (c) =>
      c.loc === "naka"
        ? {
            tStart: c.comment.vpos + beforeVpos(c),
            tEnd: c.comment.vpos + c.comment.long + 125,
          }
        : { tStart: c.comment.vpos, tEnd: c.comment.vpos + c.comment.long };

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

    const config = nico.ctx.config;
    const liveOpacity = utils.getConfig(config.contextFillLiveOpacity, false);
    // The library lays comments out in *config* space (canvasWidth/Height,
    // 1920x1080 by default) and draws them through a renderer scale transform when
    // the canvas is smaller. Sprites are rasterised 1:1 in config space, so the
    // compositor has to apply the same transform: the manifest is emitted in canvas
    // space, with sprite.w/h being the *drawn* size of the config-sized sprite file.
    const configScale = {
      x: w / config.canvasWidth,
      y: h / config.canvasHeight,
      configWidth: config.canvasWidth,
      configHeight: config.canvasHeight,
    };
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
          utils.getPosX(c.comment, c.comment.vpos, config, false) *
          configScale.x,
        vx: isNaka
          ? ((config.commentDrawRange +
              c.comment.width * config.nakaCommentSpeedOffset) /
              (c.comment.long + 100)) *
            configScale.x
          : 0,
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

// Sprites: bake in chunks so no single CDP payload gets huge.
const spriteIds = new Map();
const sprites = [];
let pngBytes = 0;
const bakeStarted = performance.now();
for (let start = 0; start < prepared.matchesCommentCount; start += chunkSize) {
  const end = Math.min(start + chunkSize, prepared.matchesCommentCount);
  const chunk = await page.evaluate(
    ({ startIndex, endIndex }) => {
      const { comments, emitted } = window.__bake;
      const out = [];
      for (let i = startIndex; i < endIndex; i += 1) {
        const c = comments[i];
        if (emitted.has(c.cacheKey)) {
          out.push({ key: c.cacheKey, data: null, pad: null, size: null });
          continue;
        }
        emitted.add(c.cacheKey);
        const image = c.getTextImage();
        if (!image) {
          out.push({ key: c.cacheKey, data: null, pad: null, size: null });
          continue;
        }
        out.push({
          key: c.cacheKey,
          data: image.canvas.toDataURL("image/png"),
          pad: image.getImagePadding(),
          size: image.getSize(),
        });
      }
      return out;
    },
    { startIndex: start, endIndex: end },
  );
  for (const item of chunk) {
    if (item.data === null) continue;
    if (!spriteIds.has(item.key)) {
      const id = sprites.length;
      spriteIds.set(item.key, id);
      const base64 = item.data.slice(item.data.indexOf(",") + 1);
      const file = `sprites/${id}.png`;
      mkdirSync(dirname(join(outDir, file)), { recursive: true });
      writeFileSync(join(outDir, file), Buffer.from(base64, "base64"));
      pngBytes += Buffer.byteLength(base64, "base64");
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

const comments = prepared.entries.map((e) => {
  const id = spriteIds.get(e.key);
  const { key, ...rest } = e;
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
writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest)}\n`);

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
