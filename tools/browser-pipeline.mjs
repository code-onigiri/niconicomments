#!/usr/bin/env node
/**
 * Browser-only offline danmaku compositor (throughput benchmark).
 *
 * Runs the entire pipeline inside Chromium: the published library
 * (`dist/bundle.js`, WebGL2Renderer) draws the comments, WebCodecs
 * `VideoDecoder` supplies the video frames from the input mp4, the two are
 * composited on a 2D canvas and pushed into `VideoEncoder`. Encoded chunks are
 * written as an Annex-B elementary stream so `ffmpeg -i out.h264 -c copy out.mp4`
 * produces a playable file.
 *
 * Composition order (comment pixels stay byte-identical to the library output):
 *   1. the library renders comments on its own WebGL2 canvas (transparent bg),
 *   2. the decoded video frame is drawn onto an opaque 2D output canvas,
 *   3. the comment canvas is drawn on top with `drawImage` (source-over).
 * The comment canvas is never re-drawn by anything, so its pixels come straight
 * from `NiconiComments.drawCanvas`.
 *
 * Usage:
 *   node tools/browser-pipeline.mjs --data docs/sample/commentdata/3.json \
 *     --from 3435 --to 4035 --fps 60 --input /tmp/bake/win600/video.mp4 \
 *     --out /tmp/browser-pipeline/out.h264
 *
 * Chromium/ffmpeg discovery order: --executable/--ffmpeg, then
 * $BROWSER_PIPELINE_CHROMIUM / $FFMPEG, then $PATH, then the Nix store
 * (Playwright's bundled browsers lack their shared libraries on NixOS, and the
 * bundled ffmpeg has no mp4 demuxer).
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { chromium } from "@playwright/test";

const argv = process.argv.slice(2);
const opt = new Map();
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith("--")) {
    const next = argv[i + 1];
    opt.set(argv[i].slice(2), next && !next.startsWith("--") ? next : "true");
  }
}

const dataPath = opt.get("data");
const inputPath = opt.get("input");
const from = Number(opt.get("from"));
const to = Number(opt.get("to"));
const fps = Number(opt.get("fps") ?? 60);
if (
  !dataPath ||
  !inputPath ||
  !Number.isFinite(from) ||
  !Number.isFinite(to) ||
  !Number.isFinite(fps)
) {
  console.error(
    "usage: node tools/browser-pipeline.mjs --data <comments.json> --input <video.mp4> --from <vpos> --to <vpos> --fps <fps> [--out <out.h264>] [--width 1920] [--height 1080] [--bitrate 12000000] [--depth 8] [--timeout 900000] [--executable <chromium>] [--ffmpeg <ffmpeg>] [--no-gpu] [--no-encode] [--no-mux]",
  );
  process.exit(2);
}
const width = Number(opt.get("width") ?? 1920);
const height = Number(opt.get("height") ?? 1080);
const bitrate = Number(opt.get("bitrate") ?? 12_000_000);
const depth = Number(opt.get("depth") ?? 8);
const outFile = resolve(opt.get("out") ?? "/tmp/browser-pipeline/out.h264");
const useGpu = !argv.includes("--no-gpu");
const doMux = !argv.includes("--no-mux");
const doEncode = !argv.includes("--no-encode");
const frames = Math.round(((to - from) * fps) / 100);
if (frames <= 0) {
  console.error(`empty range: from=${from} to=${to} fps=${fps}`);
  process.exit(2);
}

/* ─── external tool discovery ─── */

// NixOS has no global lib/ffmpeg; fall back to the newest matching store path.
const nixStore = (re, bin) => {
  try {
    return readdirSync("/nix/store")
      .filter((name) => re.test(name))
      .sort()
      .reverse()
      .map((name) => `/nix/store/${name}/bin/${bin}`)
      .filter(existsSync);
  } catch {
    return [];
  }
};
const onPath = (bin) =>
  (process.env.PATH ?? "")
    .split(":")
    .map((p) => join(p, bin))
    .find(existsSync);
const pick = (...candidates) =>
  candidates.flat().find((p) => p && existsSync(p));
const flag = (name) => (opt.get(name) === "true" ? null : opt.get(name));

const ffmpeg = pick(
  flag("ffmpeg"),
  process.env.FFMPEG,
  onPath("ffmpeg"),
  nixStore(/^\w{32}-ffmpeg-[\d.]+-bin$/, "ffmpeg"),
);
const ffprobe = pick(
  process.env.FFPROBE,
  ffmpeg && join(dirname(ffmpeg), "ffprobe"),
  onPath("ffprobe"),
);
const executable = pick(
  flag("executable"),
  process.env.BROWSER_PIPELINE_CHROMIUM,
  process.env.BAKE_CHROMIUM,
  nixStore(/^\w{32}-chromium-[\d.]+$/, "chromium"),
);
if (!ffmpeg) {
  console.error("ffmpeg not found (--ffmpeg, $FFMPEG, $PATH, nix store)");
  process.exit(2);
}

/* ─── demux: mp4 -> Annex-B (VideoDecoder runs in Annex-B when description is absent) ─── */

const annexbPath = join(dirname(outFile), "input.annexb.h264");
mkdirSync(dirname(outFile), { recursive: true });
execFileSync(
  ffmpeg,
  [
    "-v",
    "error",
    "-y",
    "-i",
    inputPath,
    "-c:v",
    "copy",
    "-bsf:v",
    "h264_mp4toannexb",
    "-f",
    "h264",
    annexbPath,
  ],
  { stdio: "inherit" },
);
const probe = (file) =>
  JSON.parse(
    execFileSync(
      ffprobe,
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,width,height,r_frame_rate,nb_frames,profile,level",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf8" },
    ),
  ).streams[0];
const inInfo = probe(inputPath);
if (inInfo.codec_name !== "h264") {
  console.error(`unsupported input codec: ${inInfo.codec_name} (h264 only)`);
  process.exit(2);
}
console.error(
  `input: ${inInfo.width}x${inInfo.height} ${inInfo.r_frame_rate} ${inInfo.profile} ${inInfo.nb_frames}f -> ${annexbPath}`,
);

/* ─── in-page pipeline ─── */

/** Runs inside the page. Self-contained: browser globals + `cfg` only. */
function runPipeline(cfg) {
  const now = () => performance.now();
  const hex2 = (v) => v.toString(16).padStart(2, "0").toUpperCase();

  /** Splits an Annex-B stream into access units (each keeps its start codes). */
  function splitAnnexB(bytes) {
    const nals = [];
    for (let i = 0; i + 3 <= bytes.length; ) {
      if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
        nals.push({ sc: i, payload: i + 3 });
        i += 3;
      } else if (
        bytes[i] === 0 &&
        bytes[i + 1] === 0 &&
        bytes[i + 2] === 0 &&
        bytes[i + 3] === 1
      ) {
        nals.push({ sc: i, payload: i + 4 });
        i += 4;
      } else {
        i += 1;
      }
    }
    // first_mb_in_slice (ue(v)) decides whether a VCL NAL starts a new picture.
    const firstMbInSlice = (start) => {
      const buf = [];
      for (let i = start, n = 0; i < bytes.length && n < 8; i += 1) {
        if (
          i + 2 < bytes.length &&
          bytes[i] === 0 &&
          bytes[i + 1] === 0 &&
          bytes[i + 2] === 3
        ) {
          buf.push(0, 0);
          i += 2;
        } else {
          buf.push(bytes[i]);
        }
        n += 1;
      }
      let bit = 0;
      const readBit = () => {
        const b = (buf[bit >> 3] >> (7 - (bit & 7))) & 1;
        bit += 1;
        return b;
      };
      let zeros = 0;
      while (bit < buf.length * 8 && readBit() === 0) zeros += 1;
      let value = 0;
      for (let i = 0; i < zeros; i += 1) value = (value << 1) | readBit();
      return (1 << zeros) - 1 + value;
    };

    const aus = [];
    let start = 0;
    let hasVcl = false;
    let key = false;
    let sps = null;
    for (let k = 0; k < nals.length; k += 1) {
      const { payload } = nals[k];
      const type = bytes[payload] & 0x1f;
      const isVcl = type === 1 || type === 5;
      if (k > 0) {
        const startsNew = isVcl
          ? hasVcl && firstMbInSlice(payload + 1) === 0
          : hasVcl;
        if (startsNew) {
          aus.push({ start, end: nals[k].sc, key });
          start = nals[k].sc;
          hasVcl = false;
          key = false;
        }
      }
      if (type === 7) sps = payload;
      if (isVcl) hasVcl = true;
      if (type === 5) key = true;
    }
    aus.push({ start, end: bytes.length, key });

    let codec = "avc1.42E01E";
    if (sps !== null) {
      codec = `avc1.${hex2(bytes[sps + 1])}${hex2(bytes[sps + 2])}${hex2(bytes[sps + 3])}`;
    }
    return {
      aus: aus.map((a) => ({
        data: bytes.subarray(a.start, a.end),
        key: a.key,
      })),
      codec,
    };
  }

  return (async () => {
    const gpuInfo = (() => {
      const gl = document.createElement("canvas").getContext("webgl2");
      if (!gl) return { webgl2: false };
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      return {
        webgl2: true,
        renderer: dbg
          ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
          : gl.getParameter(gl.RENDERER),
        vendor: dbg
          ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)
          : gl.getParameter(gl.VENDOR),
        version: gl.getParameter(gl.VERSION),
        software: /swiftshader|llvmpipe|software/i.test(
          String(
            dbg
              ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
              : gl.getParameter(gl.RENDERER),
          ),
        ),
      };
    })();

    const streamBytes = new Uint8Array(
      await (await fetch(`${cfg.origin}/stream.h264`)).arrayBuffer(),
    );
    console.log(`stream: ${streamBytes.length}B`);
    const { aus, codec } = splitAnnexB(streamBytes);
    console.log(
      `aus: ${aus.length} codec: ${codec} key: ${aus.filter((a) => a.key).length}`,
    );
    const dataJson = await (await fetch(`${cfg.origin}/comments.json`)).text();

    // ── library: comments render on their own WebGL2 canvas ──
    const commentCanvas = document.createElement("canvas");
    commentCanvas.width = cfg.width;
    commentCanvas.height = cfg.height;
    document.body.appendChild(commentCanvas);
    const renderer = new NiconiComments.internal.renderer.WebGL2Renderer(
      commentCanvas,
    );
    const buildStart = now();
    const nico = new NiconiComments(renderer, JSON.parse(dataJson), {
      format: "formatted",
    });
    const buildMs = now() - buildStart;

    // ── composite target (opaque: video underneath, comments on top) ──
    const outCanvas = document.createElement("canvas");
    outCanvas.width = cfg.width;
    outCanvas.height = cfg.height;
    const outCtx = outCanvas.getContext("2d", { alpha: false });
    outCtx.fillStyle = "#000";
    outCtx.fillRect(0, 0, cfg.width, cfg.height);

    const { activeMax, windowComments } = (() => {
      let max = 0;
      let union = 0;
      const seen = new Set();
      for (let t = cfg.from; t < cfg.to; t += 1) {
        const list = nico.timeline[t];
        if (!list) continue;
        if (list.length > max) max = list.length;
        for (const c of list) {
          if (seen.has(c)) continue;
          seen.add(c);
          union += 1;
        }
      }
      return { activeMax: max, windowComments: union };
    })();
    console.log(
      `library built in ${buildMs.toFixed(0)}ms, comments=${nico.comments.length}, windowComments=${windowComments}, activeMax=${activeMax}`,
    );

    // ── WebCodecs decode (Annex-B: no description => Annex-B chunks) ──
    const tsOf = (i) => Math.round((i * 1e6) / cfg.fps);
    const dur = Math.round(1e6 / cfg.fps);
    const outputs = new Map();
    const waiters = new Map();
    let decodeError = null;
    let fed = 0;
    const decoder = new VideoDecoder({
      output: (frame) => {
        const w = waiters.get(frame.timestamp);
        if (w) {
          waiters.delete(frame.timestamp);
          w.res(frame);
        } else {
          outputs.set(frame.timestamp, frame);
        }
      },
      error: (e) => {
        decodeError = e;
        for (const w of waiters.values()) w.rej(e);
        waiters.clear();
      },
    });
    const decodeConfig = {
      codec,
      codedWidth: cfg.width,
      codedHeight: cfg.height,
      optimizeForLatency: true,
    };
    const decodeSupport = await VideoDecoder.isConfigSupported(
      decodeConfig,
    ).catch((e) => ({ supported: false, error: String(e) }));
    decoder.configure(decodeConfig);
    console.log(`decode support: ${JSON.stringify(decodeSupport)}`);
    const hwDecodeSupport = await VideoDecoder.isConfigSupported({
      ...decodeConfig,
      hardwareAcceleration: "prefer-hardware",
    }).catch((e) => ({ supported: false, error: String(e) }));

    const feed = (upto) => {
      while (fed < aus.length && fed <= upto + cfg.depth) {
        const au = aus[fed];
        decoder.decode(
          new EncodedVideoChunk({
            type: au.key ? "key" : "delta",
            timestamp: tsOf(fed),
            duration: dur,
            data: au.data,
          }),
        );
        fed += 1;
      }
    };
    const frameAt = (ts) => {
      if (outputs.has(ts)) {
        const f = outputs.get(ts);
        outputs.delete(ts);
        return Promise.resolve(f);
      }
      return new Promise((res, rej) => {
        if (decodeError) rej(decodeError);
        else waiters.set(ts, { res, rej });
      });
    };

    // ── WebCodecs encode (Annex-B output) ──
    const chunks = [];
    let encodeError = null;
    const encoder = cfg.encode
      ? new VideoEncoder({
          output: (chunk) => {
            const buf = new Uint8Array(chunk.byteLength);
            chunk.copyTo(buf);
            chunks.push(buf);
          },
          error: (e) => {
            encodeError = e;
          },
        })
      : null;
    const baseConfig = {
      codec: "avc1.64002A",
      width: cfg.width,
      height: cfg.height,
      bitrate: cfg.bitrate,
      framerate: cfg.fps,
      latencyMode: "realtime",
    };
    const encodeConfig = { ...baseConfig, avc: { format: "annexb" } };
    const encodeSupport = encoder
      ? await VideoEncoder.isConfigSupported(encodeConfig).catch((e) => ({
          supported: false,
          error: String(e),
        }))
      : null;
    if (encoder) {
      encoder.configure(encodeSupport.supported ? encodeConfig : baseConfig);
      console.log(`encode support: ${JSON.stringify(encodeSupport)}`);
    } else {
      console.log("encode: disabled (--no-encode)");
    }
    const hwEncodeSupport = encoder
      ? await VideoEncoder.isConfigSupported({
          ...encodeConfig,
          hardwareAcceleration: "prefer-hardware",
        }).catch((e) => ({ supported: false, error: String(e) }))
      : null;

    const dequeue = () =>
      new Promise((res) => {
        encoder.addEventListener("dequeue", res, { once: true });
      });

    // ─── frame loop ───
    const ph = {
      decodeWait: 0,
      commentDraw: 0,
      composite: 0,
      encode: 0,
      encodeBackpressure: 0,
    };
    const loopStart = now();
    for (let i = 0; i < cfg.frames; i += 1) {
      const vpos = cfg.from + (i * 100) / cfg.fps;
      feed(i);
      const t0 = now();
      const frame = await frameAt(tsOf(i));
      const t1 = now();
      ph.decodeWait += t1 - t0;
      if (decodeError || encodeError) throw decodeError ?? encodeError;

      nico.drawCanvas(vpos, true);
      const t2 = now();
      ph.commentDraw += t2 - t1;

      outCtx.drawImage(frame, 0, 0);
      frame.close();
      outCtx.drawImage(commentCanvas, 0, 0);
      const t3 = now();
      ph.composite += t3 - t2;

      if (encoder) {
        const vf = new VideoFrame(outCanvas, {
          timestamp: tsOf(i),
          duration: dur,
        });
        encoder.encode(vf, { keyFrame: i === 0 });
        vf.close();
      }
      const t4 = now();
      ph.encode += t4 - t3;

      if (encoder) {
        const t5 = now();
        while (encoder.encodeQueueSize > cfg.depth) await dequeue();
        ph.encodeBackpressure += now() - t5;
      }
    }
    if (encoder) {
      const encFlushStart = now();
      try {
        await encoder.flush();
      } catch (e) {
        throw encodeError ?? e;
      }
      ph.encodeBackpressure += now() - encFlushStart;
    }
    const wallMs = now() - loopStart;
    decoder.close();

    let total = 0;
    for (const c of chunks) total += c.length;
    const h264 = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      h264.set(c, off);
      off += c.length;
    }

    return {
      gpu: gpuInfo,
      codec,
      aus: aus.length,
      decodeConfig,
      decodeSupport,
      hwDecodeSupport,
      hwEncodeSupport,
      encodeConfig: encoder
        ? encodeSupport.supported
          ? encodeConfig
          : baseConfig
        : null,
      encodeSupport,
      encodeQueueSize: encoder ? encoder.encodeQueueSize : 0,
      buildMs,
      activeMax,
      windowComments,
      encode: !!encoder,
      comments: nico.comments.length,
      phases: ph,
      wallMs,
      chunks: chunks.length,
      h264Bytes: h264.length,
      h264Base64: (() => {
        let s = "";
        for (let i = 0; i < h264.length; i += 0x8000) {
          s += String.fromCharCode.apply(null, h264.subarray(i, i + 0x8000));
        }
        return btoa(s);
      })(),
    };
  })();
}

/* ─── run ─── */

let t = performance.now();
const step = (label) => {
  console.error(`[node] ${label}: ${(performance.now() - t).toFixed(0)}ms`);
  t = performance.now();
};

const gpuArgs = useGpu
  ? [
      "--enable-gpu",
      "--ignore-gpu-blocklist",
      "--use-gl=angle",
      "--use-angle=vulkan",
      "--disable-gpu-sandbox",
      "--enable-features=Vulkan,VaapiVideoDecoder,VaapiVideoEncoder,AcceleratedVideoDecodeLinuxGL,AcceleratedVideoEncoder",
    ]
  : [];
const browser = await chromium.launch({
  executablePath: executable,
  args: ["--no-sandbox", ...gpuArgs],
});
step("launch");
const page = await browser.newPage({ viewport: { width, height } });
page.on("pageerror", (e) => console.error("pageerror:", e.message));
page.on("console", (m) => {
  const type = m.type();
  if (type === "error" || type === "warning")
    console.error(`${type}: ${m.text()}`);
  else console.error(`page: ${m.text()}`);
});

const origin = "https://pipeline.local";
await page.route(`${origin}/**`, (route) => {
  const { pathname } = new URL(route.request().url());
  const headers = { "access-control-allow-origin": "*" };
  if (pathname === "/blank") {
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><meta charset=utf-8><title>browser-pipeline</title>",
      headers,
    });
  }
  if (pathname === "/comments.json") {
    return route.fulfill({
      path: resolve(dataPath),
      contentType: "application/json",
      headers,
    });
  }
  if (pathname === "/stream.h264") {
    return route.fulfill({
      path: annexbPath,
      contentType: "application/octet-stream",
      headers,
    });
  }
  return route.fulfill({ status: 404, headers });
});
// https origin: WebCodecs is only exposed in a secure context.
await page.goto(`${origin}/blank`);
await page.addScriptTag({ path: resolve("dist/bundle.js") });
step("page setup");

const withTimeout = (p, ms, label) => {
  let timer;
  return Promise.race([
    p,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`${label} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const pipelineTimeout = Number(opt.get("timeout") ?? 900_000);
const result = await withTimeout(
  page.evaluate(
    ([fn, cfg]) => {
      // eslint-disable-next-line no-new-func
      return new Function(`return (${fn})`)()(cfg);
    },
    [
      runPipeline.toString(),
      {
        origin,
        from,
        to,
        fps,
        width,
        height,
        frames,
        bitrate,
        depth,
        encode: doEncode,
      },
    ],
  ),
  pipelineTimeout,
  "pipeline",
);

step("pipeline evaluate");
await browser.close();

step("browser close");
let outMp4 = null;
let outFrames = null;
if (result.h264Bytes > 0) {
  writeFileSync(outFile, Buffer.from(result.h264Base64, "base64"));
  step("write h264");
}
if (ffprobe && result.h264Bytes > 0) {
  try {
    outFrames = Number(
      execFileSync(
        ffprobe,
        [
          "-v",
          "error",
          "-count_frames",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=nb_read_frames",
          "-of",
          "csv=p=0",
          outFile,
        ],
        { encoding: "utf8" },
      ).trim(),
    );
  } catch (e) {
    console.error(`ffprobe(out) failed: ${e.message.split("\n")[0]}`);
  }
}
if (doMux && result.h264Bytes > 0) {
  outMp4 = outFile.replace(/\.h264$/, ".mp4");
  // -r as an *input* option: the raw elementary stream carries no timestamps.
  spawnSync(
    ffmpeg,
    [
      "-v",
      "error",
      "-y",
      "-r",
      String(fps),
      "-fflags",
      "+genpts",
      "-i",
      outFile,
      "-c",
      "copy",
      outMp4,
    ],
    { stdio: "inherit" },
  );
}

const phases = result.phases;
const secs = result.wallMs / 1000;
const report = {
  input: inputPath,
  data: dataPath,
  range: { from, to, fps, frames },
  comments: result.comments,
  commentsInWindow: result.windowComments,
  maxActiveConcurrent: result.activeMax,
  encode: result.encode,
  codec: result.codec,
  accessUnits: result.aus,
  decoderConfig: result.decodeConfig,
  decoderSupported: result.decodeSupport,
  decoderHardwareSupported: result.hwDecodeSupport,
  encoderConfig: result.encodeConfig,
  encoderSupported: result.encodeSupport,
  encoderHardwareSupported: result.hwEncodeSupport,
  gpu: {
    executable: executable ?? "(playwright default)",
    args: gpuArgs,
    webgl: result.gpu,
  },
  phasesMs: {
    decodeWait: +phases.decodeWait.toFixed(1),
    commentDraw: +phases.commentDraw.toFixed(1),
    composite: +phases.composite.toFixed(1),
    encode: +phases.encode.toFixed(1),
    encodeBackpressure: +phases.encodeBackpressure.toFixed(1),
  },
  phasesPct: Object.fromEntries(
    Object.entries(phases).map(([k, v]) => [
      k,
      +((v / result.wallMs) * 100).toFixed(1),
    ]),
  ),
  perFrameMs: Object.fromEntries(
    Object.entries(phases).map(([k, v]) => [k, +(v / frames).toFixed(2)]),
  ),
  buildMs: +result.buildMs.toFixed(1),
  wallMs: +result.wallMs.toFixed(1),
  fpsOverall: +(frames / secs).toFixed(1),
  output: {
    h264: outFile,
    h264Bytes: result.h264Bytes,
    h264Frames: outFrames,
    mp4: outMp4 && existsSync(outMp4) ? outMp4 : null,
    mp4Bytes: outMp4 && existsSync(outMp4) ? statSync(outMp4).size : null,
    mp4Frames: null,
  },
};
if (report.output.mp4 && ffprobe) {
  try {
    report.output.mp4Frames = Number(
      execFileSync(
        ffprobe,
        [
          "-v",
          "error",
          "-count_frames",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=nb_read_frames",
          "-of",
          "csv=p=0",
          report.output.mp4,
        ],
        { encoding: "utf8" },
      ).trim(),
    );
  } catch {
    /* keep null */
  }
}
console.log(JSON.stringify(report));
console.error(`[node] done: ${(performance.now() - t).toFixed(0)}ms`);
