#!/usr/bin/env node
/**
 * Lightweight local web app for the offline danmaku compositor.
 *
 * One file, no dependencies: node:http + server-sent events, and it shells out to
 * the tools in this directory (bake.mjs / encode-windowed.mjs / pixel-gate.mjs),
 * so there is exactly one implementation of the pipeline.
 *
 *   node tools/webapp.mjs [--port 8123] [--work /tmp/nico-webapp]
 *
 * Then open http://127.0.0.1:8123/ — drop or type a comment JSON and a video,
 * preview a single frame against the library reference, then run the whole
 * video and download the result.
 */
import { spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir, totalmem } from "node:os";
import { basename, join, resolve } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const port = Number(arg("port", 8123));
const workDir = resolve(arg("work", "/tmp/nico-webapp"));
const toolsDir = resolve("tools");

/** Newest matching entry in /nix/store (this box is NixOS; harmless elsewhere). */
const nixStore = (pattern) => {
  try {
    const hits = readdirSync("/nix/store")
      .filter((n) => pattern.test(n))
      .sort();
    return hits.length > 0 ? join("/nix/store", hits.at(-1)) : null;
  } catch {
    return null;
  }
};

const mesa = nixStore(/^[a-z0-9]+-mesa-2[0-9.]+$/);
const vulkanLoader = nixStore(/^[a-z0-9]+-vulkan-loader-[0-9.]+$/);
const ffmpegBin = nixStore(/^[a-z0-9]+-ffmpeg-[0-9.]+-bin$/);
const chromiumDir = nixStore(/^[a-z0-9]+-chromium-[0-9.]+$/);

const childEnv = {
  ...process.env,
  BAKE_CHROMIUM:
    process.env.BAKE_CHROMIUM ??
    (chromiumDir ? join(chromiumDir, "bin/chromium") : undefined),
  COMPOSITOR:
    process.env.COMPOSITOR ??
    join(toolsDir, "compositor/target/release/compositor"),
  LD_LIBRARY_PATH: [
    vulkanLoader ? join(vulkanLoader, "lib") : null,
    mesa ? join(mesa, "lib") : null,
    process.env.LD_LIBRARY_PATH,
  ]
    .filter(Boolean)
    .join(":"),
  VK_DRIVER_FILES: mesa
    ? join(mesa, "share/vulkan/icd.d/intel_icd.x86_64.json")
    : undefined,
  PATH: [ffmpegBin ? join(ffmpegBin, "bin") : null, process.env.PATH]
    .filter(Boolean)
    .join(":"),
};

mkdirSync(join(workDir, "uploads"), { recursive: true });
mkdirSync(join(workDir, "jobs"), { recursive: true });

const jobs = new Map();
const subscribers = new Set();
let active = null;

const broadcast = (event, data) => {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subscribers) res.write(payload);
};

const jobPaths = (id) => ({
  dir: join(workDir, "jobs", id),
  bake: join(workDir, "jobs", id, "bake"),
  output: join(workDir, "jobs", id, "out.mp4"),
  cand: join(workDir, "jobs", id, "frame.png"),
  ref: join(workDir, "jobs", id, "reference.png"),
});

const jobRecordPath = (id) => join(jobPaths(id).dir, "job.json");

/** Mirrors a job to disk so finished, interrupted and cancelled runs stay listable. */
const saveJobRecord = (job) => {
  try {
    const { session, ...cfg } = job.cfg ?? {};
    writeFileSync(
      jobRecordPath(job.id),
      `${JSON.stringify(
        {
          id: job.id,
          kind: job.kind,
          state: job.state,
          startedAt: job.startedAt,
          resumed: job.resumed,
          finishedAt: job.finishedAt ?? null,
          error: job.error ?? null,
          cfg,
          result: job.result ?? null,
        },
        null,
        1,
      )}\n`,
    );
  } catch {
    // a job must not fail because its record could not be written
  }
};

/** Runs from before job records existed: infer what the files tell us. */
const legacyRecord = (id) => {
  const p = jobPaths(id);
  let startedAt = null;
  try {
    startedAt = statSync(p.dir).mtime.toISOString();
  } catch {
    return null;
  }
  const commentsDir = join(p.dir, "comments");
  if (existsSync(commentsDir)) {
    let videoId = null;
    let progress = null;
    try {
      const files = readdirSync(commentsDir);
      // "sm9.json" / "sm9.jsonl" / "sm9.state.json" all name the same video
      videoId = files.map((f) => f.split(".")[0]).find(Boolean) ?? null;
      const stateFile = files.find((f) => f.endsWith(".state.json"));
      if (stateFile) {
        progress = JSON.parse(
          readFileSync(join(commentsDir, stateFile), "utf8"),
        );
      }
    } catch {
      // unreadable leftovers are still worth listing
    }
    const done = Boolean(
      videoId && existsSync(join(commentsDir, `${videoId}.json`)),
    );
    return {
      id,
      kind: "fetch",
      state: done ? "done" : "interrupted",
      startedAt,
      finishedAt: startedAt,
      error: null,
      cfg: { videoId },
      progress,
      legacy: true,
      result: done
        ? {
            kind: "fetch",
            comments: progress?.comments ?? 0,
            firstData: join(commentsDir, `${videoId}.json`),
            files: [join(commentsDir, `${videoId}.json`)],
          }
        : null,
    };
  }
  const kind = existsSync(p.output)
    ? "encode"
    : existsSync(p.cand)
      ? "preview"
      : existsSync(p.bake)
        ? "inspect"
        : null;
  if (!kind) return null;
  return {
    id,
    kind,
    state: "done",
    startedAt,
    finishedAt: startedAt,
    error: null,
    cfg: {},
    legacy: true,
    result:
      kind === "encode"
        ? { kind: "encode", output: `/api/output?job=${id}` }
        : null,
  };
};

/** The on-disk record of a job (used for runs from earlier server sessions). */
const readJobRecord = (id) => {
  try {
    return JSON.parse(readFileSync(jobRecordPath(id), "utf8"));
  } catch {
    return null;
  }
};

/** Runs one child process, streaming its output to the job log. */
const runStep = (job, cmd, args) =>
  new Promise((resolvePromise, rejectPromise) => {
    job.log(
      `$ ${basename(cmd)} ${args.map((a) => (a.length > 60 ? `${a.slice(0, 60)}…` : a)).join(" ")}`,
    );
    // node children get the heap cap; other tools (the compositor) must not
    const child = spawn(cmd, cmd === node ? [...childHeapCap, ...args] : args, {
      env: childEnv,
      cwd: resolve("."),
      detached: true,
    });
    job.proc = child;
    const onData = (buf) => {
      for (const line of String(buf).split("\n")) {
        if (line.trim()) job.log(line);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      job.proc = null;
      if (job.cancelled) return rejectPromise(new Error("cancelled"));
      if (code === 0) return resolvePromise();
      rejectPromise(new Error(`${basename(cmd)} exited ${code}`));
    });
  });

const node = process.execPath;
// Comment logs used to be read whole into memory; a heap cap of 70% of the
// machine memory turns any future regression into a failed job instead of a
// machine-wide swap death (the streaming readers need a few tens of MB).
const childHeapMb = Math.floor((totalmem() / 1048576) * 0.7);
const childHeapCap = [`--max-old-space-size=${childHeapMb}`];

async function runPreview(job, cfg) {
  const p = jobPaths(job.id);
  const vpos = Math.round(cfg.vpos);
  await runStep(job, node, [
    join(toolsDir, "bake.mjs"),
    "--data",
    cfg.data,
    "--out",
    p.bake,
    "--from",
    String(vpos),
    "--to",
    String(vpos + 1),
    "--frames",
    String(vpos),
    "--width",
    String(cfg.width),
    "--height",
    String(cfg.height),
  ]);
  const baked = JSON.parse(readFileSync(join(p.bake, "manifest.json"), "utf8"));
  job.reference = join(p.bake, `reference/frame_${vpos}.png`);
  if (baked.comments.length === 0) {
    job.log(
      `注意: vpos ${vpos} にコメントがありません（vposを変えてください）`,
    );
    return { kind: "preview", vpos, comments: 0, sprites: 0, gate: null };
  }
  await runStep(job, childEnv.COMPOSITOR, [
    "--manifest",
    join(p.bake, "manifest.json"),
    "--frame",
    String(vpos),
    "--out",
    p.cand,
  ]);
  const gate = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      node,
      [
        join(toolsDir, "pixel-gate.mjs"),
        "--reference",
        join(p.bake, `reference/frame_${vpos}.png`),
        "--candidate",
        p.cand,
      ],
      { env: childEnv },
    );
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.on("close", () => {
      try {
        resolvePromise(JSON.parse(out.trim().split("\n").at(-1)));
      } catch (e) {
        rejectPromise(e);
      }
    });
  });
  return {
    kind: "preview",
    vpos,
    comments: baked.comments.length,
    sprites: baked.sprites.length,
    gate,
  };
}

async function runEncode(job, cfg) {
  const p = jobPaths(job.id);
  const args = [
    join(toolsDir, "encode-windowed.mjs"),
    "--data",
    cfg.data,
    "--bake-dir",
    p.bake,
    "--input",
    cfg.video,
    "--output",
    p.output,
    "--fps",
    String(cfg.fps),
    "--window",
    String(cfg.window),
    "--jobs",
    String(cfg.jobs),
    "--inflight",
    String(cfg.inflight),
    "--width",
    String(cfg.width),
    "--height",
    String(cfg.height),
    // Sprites are rasterised from the comment text and its style, so a re-bake
    // after a few new comments reuses them; the cache lives beside the jobs and
    // can simply be deleted (it grows with the number of distinct comments).
    "--sprite-cache",
    join(workDir, "sprite-cache"),
    // Windows whose content is unchanged reuse the mp4 they produced last time,
    // so a re-run after a few new comments only re-encodes the windows they land
    // in.
    "--segment-cache",
    join(workDir, "segment-cache"),
  ];
  if (cfg.overlay) args.push("--overlay");
  const child = spawn(node, [...childHeapCap, ...args], {
    env: childEnv,
    cwd: resolve("."),
    detached: true,
  });
  job.proc = child;
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (buf) => {
    stderr += String(buf);
    for (const line of String(buf).split("\n")) if (line.trim()) job.log(line);
  });
  child.stdout.on("data", (buf) => {
    stdout += String(buf);
    for (const line of String(buf).split("\n")) {
      if (line.trim())
        job.log(line.length > 400 ? `${line.slice(0, 400)}…` : line);
    }
  });
  let stats = null;
  await new Promise((resolvePromise, rejectPromise) => {
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      job.proc = null;
      if (job.cancelled) return rejectPromise(new Error("cancelled"));
      try {
        const start = stdout.lastIndexOf("\n{");
        stats = JSON.parse(stdout.slice(start === -1 ? 0 : start + 1));
      } catch {
        stats = null;
      }
      if (code === 0 && stats) return resolvePromise();
      rejectPromise(
        new Error(
          `encode-windowed exited ${code}; stats=${stats ? "parsed" : "null"}; stderr tail ${JSON.stringify(String(stderr).slice(-400))} | stdout tail ${JSON.stringify(stdout.slice(-120))}`,
        ),
      );
    });
  });
  job.output = p.output;
  return { kind: "encode", output: `/api/output?job=${job.id}`, stats };
}

async function runInspect(job, cfg) {
  const child = spawn(
    node,
    [
      ...childHeapCap,
      join(toolsDir, "bake.mjs"),
      "--inspect",
      "--data",
      cfg.data,
      "--from",
      String(Math.round(cfg.vpos ?? 0)),
    ],
    { env: childEnv, cwd: resolve(".") },
  );
  job.proc = child;
  let stdout = "";
  child.stdout.on("data", (d) => {
    stdout += d;
  });
  child.stderr.on("data", (buf) => {
    for (const line of String(buf).split("\n")) if (line.trim()) job.log(line);
  });
  const stats = await new Promise((resolvePromise, rejectPromise) => {
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      job.proc = null;
      if (job.cancelled) return rejectPromise(new Error("cancelled"));
      try {
        const start = stdout.indexOf("{");
        resolvePromise(JSON.parse(stdout.slice(start)));
      } catch (e) {
        rejectPromise(new Error(`inspect failed (exit ${code}): ${e.message}`));
      }
    });
  });
  return { kind: "inspect", stats };
}

/** Runs tools/fetch-comments.mjs (bulk download, past logs included). */
async function runFetch(job, cfg) {
  const outDir = join(jobPaths(job.id).dir, "comments");
  const args = [
    join(toolsDir, "fetch-comments.mjs"),
    "--video",
    String(cfg.videoId),
    "--out",
    outDir,
    "--max",
    String(cfg.fetchMax ?? 20000),
    "--interval",
    String(cfg.fetchInterval ?? 1100),
  ];
  if (cfg.fetchSince) args.push("--since", String(cfg.fetchSince));
  if (cfg.recentOnly) args.push("--recent-only");
  // A session typed into the browser form is handed to the child process only;
  // it never reaches the log, the result or the disk.
  const env = cfg.session
    ? { ...childEnv, NICONICO_SESSION: String(cfg.session) }
    : childEnv;
  const child = spawn(node, [...childHeapCap, ...args], {
    env,
    cwd: resolve("."),
    // own process group so 中止 can SIGTERM the whole child (same as runStep)
    detached: true,
  });
  job.proc = child;
  let stdout = "";
  child.stdout.on("data", (d) => {
    stdout += d;
  });
  child.stderr.on("data", (buf) => {
    for (const line of String(buf).split("\n")) if (line.trim()) job.log(line);
  });
  const results = await new Promise((resolvePromise, rejectPromise) => {
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      job.proc = null;
      if (job.cancelled) return rejectPromise(new Error("cancelled"));
      try {
        resolvePromise(JSON.parse(stdout.slice(stdout.indexOf("["))));
      } catch (e) {
        rejectPromise(new Error(`fetch failed (exit ${code}): ${e.message}`));
      }
    });
  });
  const fatal = results.find((r) => r.fatal);
  const ok = results.filter((r) => !r.error);
  if (fatal || ok.length === 0) {
    // e.g. an expired session: the run stopped on purpose, say so instead of
    // reporting a partial success.
    throw new Error(fatal?.error ?? results[0]?.error ?? "fetch failed");
  }
  return {
    kind: "fetch",
    results,
    comments: ok.reduce((sum, r) => sum + r.comments, 0),
    files: ok.map((r) => r.file),
    firstData: ok[0].file,
  };
}

const startJob = (kind, cfg, resumeId = null) => {
  const id = resumeId ?? `job-${Date.now().toString(36)}`;
  const previous = resumeId ? readJobRecord(resumeId) : null;
  const job = {
    id,
    kind,
    cfg,
    lines: [],
    startedAt: previous?.startedAt ?? new Date().toISOString(),
    finishedAt: null,
    resumed: Boolean(resumeId),
    state: "running",
    result: null,
    error: null,
    cancelled: false,
    proc: null,
  };
  job.log = (line) => {
    job.lines.push(line);
    if (job.lines.length > 4000) job.lines.splice(0, 1000);
    broadcast("log", { job: id, line });
  };
  jobs.set(id, job);
  active = id;
  mkdirSync(jobPaths(id).dir, { recursive: true });
  saveJobRecord(job);
  const run =
    kind === "preview"
      ? runPreview
      : kind === "inspect"
        ? runInspect
        : kind === "fetch"
          ? runFetch
          : runEncode;
  run(job, cfg)
    .then((result) => {
      job.state = "done";
      job.result = result;
      job.finishedAt = new Date().toISOString();
      saveJobRecord(job);
      console.log(`[${id}] ${kind} done`);
      broadcast("done", { job: id, result });
    })
    .catch((e) => {
      job.state = job.cancelled ? "cancelled" : "error";
      job.error = String(e.message ?? e);
      job.finishedAt = new Date().toISOString();
      saveJobRecord(job);
      console.error(`[${id}] ${kind} failed: ${job.error}`);
      broadcast("failed", { job: id, error: job.error });
    })
    .finally(() => {
      active = null;
    });
  return job;
};

const PAGE = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>danmaku compositor</title>
<style>
 :root{color-scheme:dark light}
 body{margin:0;font:14px/1.5 system-ui,sans-serif;background:#14161a;color:#e8e8ea}
 header{padding:14px 18px;border-bottom:1px solid #2a2e35;display:flex;gap:16px;align-items:baseline;flex-wrap:wrap}
 h1{font-size:15px;margin:0;font-weight:600}
 main{display:grid;grid-template-columns:minmax(320px,420px) 1fr;gap:18px;padding:18px;align-items:start}
 @media(max-width:900px){main{grid-template-columns:1fr}}
 section{background:#1b1e24;border:1px solid #2a2e35;border-radius:10px;padding:14px}
 label{display:block;margin:10px 0 4px;color:#9aa3af;font-size:12px}
 input,select{width:100%;box-sizing:border-box;background:#12141a;color:inherit;border:1px solid #333a44;border-radius:6px;padding:7px 8px;font:inherit}
 .row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
 .row3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px}
 button{font:inherit;padding:9px 12px;border-radius:7px;border:1px solid #3a4450;cursor:pointer;background:#26303b;color:#e8e8ea}
 button.primary{background:#2f6f4f;border-color:#3d8a63}
 button:disabled{opacity:.45;cursor:default}
 .btns{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}
 img{max-width:100%;border-radius:6px;border:1px solid #2a2e35;background:#000}
 .grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
 .muted{color:#9aa3af;font-size:12px}
 pre{margin:0;max-height:260px;overflow:auto;background:#0f1116;border:1px solid #262b33;border-radius:8px;padding:10px;font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap}
 code{background:#0f1116;padding:1px 5px;border-radius:4px}
 .pill{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid #3a4450;color:#c3cad4}
 .ok{color:#7ee2a8}.bad{color:#ff9a9a}
 #history{width:100%;border-collapse:collapse;font-size:12px}
 #history td{padding:5px 6px;border-top:1px solid #262b33;vertical-align:top}
 #history button{padding:3px 8px;font-size:11px}
 #history td.hrow{text-align:right;white-space:nowrap}
 #history td.hrow button{margin-left:4px}
 #history td.hsum{word-break:break-all}
 #history td.hnow{white-space:nowrap}
</style></head><body>
<header><h1>danmaku compositor</h1>
 <span class="pill" id="status">起動中…</span>
 <span class="muted">コメントJSON + 動画 → 合成mp4（Chromiumでラスタライズ → wgpuで合成 → ffmpegでエンコード）</span>
</header>
<main>
 <div>
  <section>
   <h1 style="margin-bottom:8px">コメントを取得（ニコニコ）</h1>
   <label>動画ID（sm9 など）</label>
   <input id="fetchId" placeholder="sm46647529">
   <div class="row3">
    <div><label>最大件数</label><input id="fetchMax" value="20000"></div>
    <div><label>この日時まで</label><input id="fetchSince" placeholder="2020-01-01"></div>
    <div><label>直近のみ</label><select id="fetchRecent"><option value="0">off</option><option value="1">on</option></select></div>
   </div>
   <label>user_session cookie（過去ログの取得に必要／サーバには保存しません）</label>
   <input id="session" type="password" autocomplete="off" placeholder="値のみ、または user_session=値">
   <label style="margin-top:6px"><input type="checkbox" id="sessionRemember" style="width:auto;margin-right:6px">このブラウザに記憶する</label>
   <div class="btns"><button id="btnFetch">取得</button></div>
   <p class="muted" id="fetchHint"></p>
   <p class="muted">過去ログの取得にはログイン済みの user_session が必要です（サーバ側の環境変数 <code>NICONICO_SESSION</code> か <code>--session-file</code> で渡してください。ブラウザには保存しません）。</p>
  </section>
  <section style="margin-top:14px">
   <label>コメントJSON（パス / ドラッグ&ドロップ）</label>
   <input id="data" placeholder="docs/sample/commentdata/3.json">
   <input type="file" id="dataFile" accept=".json,.xml">
   <label>動画（パス / ドラッグ&ドロップ）— プレビューには不要</label>
   <input id="video" placeholder="/tmp/bake/win600/video.mp4">
   <input type="file" id="videoFile" accept="video/*">
   <div class="row3">
    <div><label>fps</label><input id="fps" value="60"></div>
    <div><label>window (frames)</label><input id="window" value="1800"></div>
    <div><label>parallel jobs</label><input id="jobs" value="4"></div>
   </div>
   <div class="row3">
    <div><label>inflight</label><input id="inflight" value="3"></div>
    <div><label>width</label><input id="width" value="1920"></div>
    <div><label>height</label><input id="height" value="1080"></div>
   </div>
   <div class="row">
    <div><label>preview vpos</label><input id="vpos" value="3722"></div>
    <div><label>overlay（コメント層のみ）</label><select id="overlay"><option value="1">on</option><option value="0">off</option></select></div>
   </div>
   <div class="btns">
    <button id="btnPreview">1フレームをプレビュー</button>
    <button id="btnInspect">データを調べる</button>
    <button class="primary" id="btnRun">全体を合成</button>
    <button id="btnCancel" disabled>中止</button>
   </div>
   <p class="muted" id="hint"></p>
   <p class="muted" id="inspect"></p>
  </section>
  <section style="margin-top:14px">
   <h1 style="margin-bottom:8px">ログ</h1>
   <pre id="log">—</pre>
   <p class="muted" id="result"></p>
  </section>
 </div>
 <div>
  <section>
   <h1 style="margin-bottom:8px">プレビュー（左: ライブラリ参照 / 右: wgpu合成）</h1>
   <div class="grid2">
    <div><div class="muted">Chromium + ライブラリ</div><img id="ref" alt="reference"></div>
    <div><div class="muted">wgpu compositor</div><img id="cand" alt="candidate"></div>
   </div>
   <pre id="gate" style="margin-top:10px">—</pre>
  </section>
  <section style="margin-top:14px">
   <h1 style="margin-bottom:8px">実行履歴（中断・失敗・中止も残ります）</h1>
   <table id="history"><tbody></tbody></table>
   <p class="muted" id="historyHint">—</p>
  </section>
 </div>
</main>
<script>
const $ = (id) => document.getElementById(id);
const cfg = () => ({
  data: $("data").value.trim(), video: $("video").value.trim(),
  fps: Number($("fps").value), window: Number($("window").value), jobs: Number($("jobs").value),
  inflight: Number($("inflight").value), width: Number($("width").value), height: Number($("height").value),
  vpos: Number($("vpos").value), overlay: $("overlay").value === "1",
});
let current = null, es = null;
let histTimer = null;
const setBusy = (busy) => {
  $("btnRun").disabled = busy; $("btnPreview").disabled = busy; $("btnInspect").disabled = busy; $("btnCancel").disabled = !busy;
  // keep the history in sync while a run is in flight (fetch counts grow)
  if (busy && !histTimer) histTimer = setInterval(refreshHistory, 4000);
  if (!busy && histTimer) { clearInterval(histTimer); histTimer = null; refreshHistory(); }
};
const fail = (msg) => { setBusy(false); $("status").innerHTML = '<span class="bad">失敗</span>'; $("result").innerHTML = '<span class="bad">' + msg + '</span>'; logLine("ERROR: " + msg); };
const logLine = (line) => { const p = $("log"); p.textContent = (p.textContent === "—" ? "" : p.textContent) + line + "\\n"; p.scrollTop = p.scrollHeight; };
const probeVideoField = async () => {
  const path = $("video").value.trim();
  if (!path) return;
  const res = await fetch("/api/probe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ video: path }) });
  const info = await res.json();
  if (info.error) { $("hint").textContent = "動画を調べられません: " + info.error; return; }
  const summary = "動画: " + info.width + "x" + info.height + " / " + info.fps + "fps / " + info.frames + "フレーム / " + info.duration.toFixed(1) + "秒";
  const sizeMismatch = Number($("width").value) !== info.width || Number($("height").value) !== info.height;
  if (sizeMismatch) {
    $("width").value = info.width;
    $("height").value = info.height;
  }
  const mismatch = Math.abs(Number($("fps").value) - info.fps) > 1e-6;
  if (mismatch) {
    $("fps").value = info.fps;
    $("hint").textContent = summary + " — fps" + (sizeMismatch ? "とキャンバス" : "") + "を動画に合わせました（ずれると合成が崩れます）";
  } else {
    $("hint").textContent = summary;
  }
  logLine(summary);
};
const KIND_LABEL = { fetch: "取得", preview: "プレビュー", inspect: "データ確認", encode: "合成" };
const STATE_LABEL = { done: "完了", error: "失敗", cancelled: "中止", interrupted: "中断", running: "実行中" };
const STATE_CLASS = { done: "ok", error: "bad", cancelled: "bad", interrupted: "bad", running: "" };
let workDirShown = "";
const shortPath = (p) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";
const jobSummary = (r) => {
  const c = r.cfg ?? {};
  if (r.kind === "fetch") {
    if (r.result?.comments !== undefined) return (c.videoId ?? "-") + " / " + r.result.comments + "件";
    const got = r.progress?.comments ?? 0;
    const resume = r.legacy
      ? " — 取得済み分は残っています（同じ動画IDを再取得すると続きから）"
      : " — 「再開」で続きから";
    return (
      (c.videoId ?? "-") +
      " / " +
      got +
      "件取得済み" +
      (c.fetchMax ? "（最大" + c.fetchMax + "件）" : "") +
      (got > 0 && r.state !== "running" ? resume : "")
    );
  }
  if (r.kind === "inspect") return shortPath(c.data) + " / 最密 vpos " + (r.result?.stats?.densestVpos ?? c.vpos ?? "-");
  if (r.kind === "preview") return shortPath(c.data) + " / vpos " + (r.result?.vpos ?? c.vpos ?? "-") + (r.result ? " / " + r.result.comments + "件" : "");
  return shortPath(c.data) + " → " + shortPath(c.video);
};
const applyJobConfig = (r) => {
  const c = r.cfg ?? {};
  for (const key of ["data", "video", "fps", "window", "jobs", "inflight", "width", "height", "vpos"]) {
    if (c[key] !== undefined && c[key] !== "" && $(key)) $(key).value = c[key];
  }
  if (c.overlay !== undefined) $("overlay").value = c.overlay ? "1" : "0";
  if (r.kind === "fetch") {
    if (c.videoId) $("fetchId").value = c.videoId;
    if (c.fetchMax) $("fetchMax").value = c.fetchMax;
    $("fetchSince").value = c.fetchSince ?? "";
    $("fetchRecent").value = c.recentOnly ? "1" : "0";
  }
  $("hint").textContent = "履歴の設定を読み込みました（" + r.id + "）";
};
const showJobResult = async (r) => {
  if (r.kind === "fetch" && (r.comments?.json || r.comments?.jsonl)) {
    await loadFetchedData(r);
  } else if (r.result?.firstData) $("data").value = r.result.firstData;
  if (r.files?.ref) $("ref").src = "/api/frame?job=" + r.id + "&kind=ref";
  if (r.files?.cand) $("cand").src = "/api/frame?job=" + r.id + "&kind=cand";
  if (r.result?.kind === "encode" && r.result.output) {
    $("result").innerHTML = '完成: <a href="' + r.result.output + '">out.mp4 をダウンロード</a>';
  }
  if (r.result?.gate) $("gate").textContent = JSON.stringify(r.result.gate, null, 1);
  $("status").textContent = (KIND_LABEL[r.kind] ?? r.kind) + " の結果を表示中（" + r.id + "）";
};
const materializeJob = async (id) => {
  const res = await fetch("/api/job/materialize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ job: id }),
  });
  const out = await res.json();
  if (out.error) { fail(out.error); return null; }
  return out.file;
};
/** The fetched comments of a run (materializing an interrupted one first). */
const loadFetchedData = async (r) => {
  const file = r.comments?.json ?? (r.comments?.jsonl ? await materializeJob(r.id) : null);
  if (!file) { fail("この実行には取得済みコメントがありません"); return false; }
  $("data").value = file;
  return true;
};
const resumeFetch = async (r) => {
  applyJobConfig(r);
  $("log").textContent = "—";
  setBusy(true);
  $("status").textContent = "取得を再開中…（" + (r.progress?.comments ?? 0) + "件から）";
  const res = await fetch("/api/fetch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resumeJob: r.id, session: $("session").value.trim() }),
  });
  const out = await res.json();
  if (out.error) { fail(out.error); refreshHistory(); return; }
  current = out.job;
  listen(out.job);
  refreshHistory();
};
const refreshHistory = async () => {
  let rows = [];
  try {
    rows = (await (await fetch("/api/jobs")).json()).jobs ?? [];
  } catch {
    return;
  }
  const body = $("history").querySelector("tbody");
  body.textContent = "";
  for (const r of rows) {
    const tr = document.createElement("tr");
    tr.dataset.job = r.id;
    const when = r.startedAt ? new Date(r.startedAt).toLocaleString("ja-JP", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }) : "-";
    const td = (text, cls) => { const c = document.createElement("td"); c.textContent = text; if (cls) c.className = cls; tr.append(c); return c; };
    td(when, "muted hnow");
    td(KIND_LABEL[r.kind] ?? r.kind, "hnow");
    const st = document.createElement("td");
    st.className = "hnow";
    st.innerHTML = '<span class="' + (STATE_CLASS[r.state] ?? "") + '">' + (STATE_LABEL[r.state] ?? r.state) + "</span>";
    tr.append(st);
    const sum = td(jobSummary(r) + (r.legacy ? "（以前の実行・設定は未記録）" : ""), "hsum");
    if (r.error && r.state !== "cancelled") { const e = document.createElement("div"); e.className = "bad"; e.textContent = r.error; sum.append(e); }
    const actions = td("", "hrow");
    if (r.kind === "fetch" && !r.legacy && r.state !== "running" && (r.progress?.comments ?? 0) > 0) {
      const again = document.createElement("button");
      again.textContent = "再開";
      again.onclick = () => resumeFetch(r);
      actions.append(again);
    }
    const hasFetched = Boolean(r.comments?.json || r.comments?.jsonl);
    if (r.files?.cand || r.files?.output || r.result?.firstData || hasFetched) {
      const b = document.createElement("button");
      b.textContent = "結果";
      b.onclick = () => showJobResult(r);
      actions.append(b);
    }
    if (!r.legacy || hasFetched) {
      const use = document.createElement("button");
      use.textContent = "使う";
      use.onclick = async () => {
        applyJobConfig(r);
        if (r.kind === "fetch" && hasFetched) {
          // 中断していても、そこまで取れたコメントをそのまま使えるようにする
          if (await loadFetchedData(r)) {
            const n = r.progress?.comments ?? r.result?.comments ?? "";
            $("hint").textContent =
              "取得済み" + (n === "" ? "" : " " + n + "件") + "をコメントJSONに設定しました（" + r.id + "）";
          }
        }
      };
      actions.append(use);
    }
    if (r.state !== "running") {
      const del = document.createElement("button");
      del.textContent = "削除";
      del.onclick = async () => {
        if (!confirm("この実行の出力を削除しますか？")) return;
        await fetch("/api/job/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job: r.id }) });
        refreshHistory();
      };
      actions.append(del);
    }
    body.append(tr);
  }
  $("historyHint").textContent = rows.length
    ? rows.length + "件（出力は残っています: " + (workDirShown || "work dir") + "/jobs）"
    : "まだ実行がありません";
};
const listen = (job) => {
  if (es) es.close();
  es = new EventSource("/api/events");
  es.addEventListener("log", (e) => { const d = JSON.parse(e.data); if (d.job === job) logLine(d.line); });
  es.addEventListener("done", (e) => {
    const d = JSON.parse(e.data); if (d.job !== job) return;
    setBusy(false);
    refreshHistory();
    if (d.result.kind === "fetch") {
      const r = d.result;
      // The fetched file is what the pipeline wants next; load it so a bake
      // cannot silently run with whatever data was in the form before.
      if (r.firstData) $("data").value = r.firstData;
      $("status").textContent = "取得完了 (" + r.comments + "件)";
      $("fetchHint").innerHTML =
        '<span class="ok">' + r.comments + "件を取得しました</span>" +
        (r.complete ? "（ログの先頭まで）" : "（まだ古い方が残っています）") +
        "<br>" +
        r.files.map((f) => "<code>" + f + "</code>").join("<br>") +
        '<br><button id="btnUseFetched">このコメントを使う</button>';
      const use = document.getElementById("btnUseFetched");
      if (use) {
        use.onclick = () => {
          $("data").value = r.firstData;
          $("hint").textContent = "コメントJSONを取得結果に設定しました";
        };
      }
    } else if (d.result.kind === "inspect") {
      const s = d.result.stats;
      $("status").textContent = "データ確認完了";
      const rows = [
        "入力形式: " + s.inputFormat,
        "コメント " + s.totalComments + "件",
        "vpos " + s.vposMin + "〜" + s.vposMax,
        "最密 vpos " + s.densestVpos + " (" + s.densestCount + "件同時)",
        "指定 vpos " + $("vpos").value + " のコメント: " + s.activeAtRequestedVpos + "件",
      ];
      $("inspect").innerHTML =
        rows.join(" / ") +
        (s.notes && s.notes.length ? '<br><span class="bad">' + s.notes.join(" / ") + "</span>" : "") +
        (s.activeAtRequestedVpos === 0
          ? '<br><button id="btnUseDense">最密フレーム (vpos ' + s.densestVpos + ") を使う</button>"
          : "");
      const useDense = document.getElementById("btnUseDense");
      if (useDense)
        useDense.onclick = () => { $("vpos").value = s.densestVpos; $("hint").textContent = "vpos を " + s.densestVpos + " にしました"; };
      logLine(JSON.stringify(s));
    } else if (d.result.kind === "preview") {
      $("ref").src = "/api/frame?job=" + job + "&kind=ref&t=" + Date.now();
      $("cand").src = "/api/frame?job=" + job + "&kind=cand&t=" + Date.now();
      $("gate").textContent = JSON.stringify(d.result.gate, null, 1);
      if (d.result.comments === 0) {
        $("status").innerHTML = '<span class="bad">コメント0件</span>';
        $("hint").textContent =
          "vpos " +
          d.result.vpos +
          " にコメントがありません。「データを調べる」で範囲と入力形式を確認できます。";
      } else {
        $("status").textContent =
          "プレビュー完了 (vpos " +
          d.result.vpos +
          " / コメント" +
          d.result.comments +
          "件 / スプライト" +
          d.result.sprites +
          "枚)";
        $("hint").textContent = "";
      }
    } else {
      $("result").innerHTML = '完成: <a href="' + d.result.output + '">out.mp4 をダウンロード</a>';
      $("status").textContent = "合成完了";
      $("log").textContent += "\\n" + JSON.stringify(d.result.stats, null, 1) + "\\n";
    }
  });
  es.addEventListener("failed", (e) => { const d = JSON.parse(e.data); if (d.job === job) { fail(d.error); refreshHistory(); } });
};
const start = async (path) => {
  const body = cfg();
  if (!body.data) { fail("コメントJSONを指定してください"); return; }
  if (path === "run" && !body.video) { fail("動画を指定してください"); return; }
  $("log").textContent = "—"; $("gate").textContent = "—"; $("result").textContent = ""; setBusy(true);
  $("status").textContent = path === "preview" ? "ベイク中…" : "実行中…";
  const res = await fetch("/api/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json();
  if (json.error) { fail(json.error); return; }
  current = json.job; listen(json.job);
};
$("btnPreview").onclick = () => start("preview");
$("btnInspect").onclick = () => start("inspect");
$("btnFetch").onclick = async () => {
  const body = cfg();
  body.videoId = $("fetchId").value.trim();
  body.fetchMax = Number($("fetchMax").value) || 20000;
  body.fetchSince = $("fetchSince").value.trim();
  body.recentOnly = $("fetchRecent").value === "1";
  body.session = $("session").value.trim();
  try {
    if ($("sessionRemember").checked && body.session) {
      localStorage.setItem("niconico_session", body.session);
    } else {
      localStorage.removeItem("niconico_session");
    }
  } catch {
    // storage unavailable: the session still applies to this run
  }
  if (!body.videoId) { fail("動画IDを指定してください"); return; }
  $("log").textContent = "—"; $("fetchHint").textContent = ""; setBusy(true);
  $("status").textContent = "取得中…（1リクエスト約1秒・数百件ずつ）";
  const res = await fetch("/api/fetch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json();
  if (json.error) { fail(json.error); return; }
  current = json.job; listen(json.job);
};
$("btnRun").onclick = () => start("run");
$("btnCancel").onclick = async () => { if (current) await fetch("/api/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job: current }) }); };
const upload = async (file, kind) => {
  $("hint").textContent = file.name + " をアップロード中…";
  const res = await fetch("/api/upload?kind=" + kind + "&name=" + encodeURIComponent(file.name), { method: "POST", body: file });
  const json = await res.json();
  if (json.path) { $(kind === "comments" ? "data" : "video").value = json.path; $("hint").textContent = "アップロード完了: " + json.path; }
  else $("hint").textContent = "アップロード失敗: " + (json.error ?? "");
  return json;
};
$("dataFile").onchange = (e) => e.target.files[0] && upload(e.target.files[0], "comments");
$("videoFile").onchange = (e) => e.target.files[0] && upload(e.target.files[0], "video").then(() => probeVideoField());
$("video").addEventListener("change", () => probeVideoField());
for (const drop of [["data", "comments"], ["video", "video"]]) {
  const el = $(drop[0]);
  el.addEventListener("dragover", (e) => e.preventDefault());
  el.addEventListener("drop", (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) upload(f, drop[1]); });
}
fetch("/api/status").then((r) => r.json()).then((s) => {
  workDirShown = s.workDir ?? "";
  refreshHistory();
  $("status").textContent = "準備OK";
  $("hint").textContent =
    "compositor: " +
    (s.compositorOk ? "ok" : "未ビルド（cd tools/compositor && cargo build --release）") +
    " / ffmpeg: " + (s.ffmpeg ?? "PATH依存") +
    " / chromium: " + (s.chromium ? "ok" : "未検出") +
    " / cookie: " + (s.session ? "あり（過去ログ可）" : "なし（直近のみ・NICONICO_SESSION で渡せます）");
  if (s.sample) $("data").value = s.sample;
  try {
    const stored = localStorage.getItem("niconico_session");
    if (stored) {
      $("session").value = stored;
      $("sessionRemember").checked = true;
    }
  } catch {
    // ignore
  }
});
</script></body></html>`;

const readBody = (req, limit = 4 * 1024 ** 3) =>
  new Promise((resolvePromise) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) req.destroy();
      else chunks.push(c);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
  });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const json = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      json(200, {
        compositorOk: existsSync(childEnv.COMPOSITOR),
        chromium: existsSync(childEnv.BAKE_CHROMIUM ?? ""),
        ffmpeg: ffmpegBin,
        workDir,
        active,
        // Whether a niconico session is available for past logs (value never leaves the server).
        session: Boolean(
          process.env.NICONICO_SESSION ||
            process.env.NICONICO_SESSION_FILE ||
            existsSync(join(homedir(), ".config", "niconicomments", "session")),
        ),
        sample: existsSync("docs/sample/commentdata/3.json")
          ? "docs/sample/commentdata/3.json"
          : null,
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/probe") {
      const cfg = JSON.parse((await readBody(req, 1024 ** 2)).toString("utf8"));
      if (!cfg.video || !existsSync(cfg.video)) {
        json(400, { error: `動画が見つかりません: ${cfg.video ?? ""}` });
        return;
      }
      const probed = await new Promise((resolvePromise) => {
        const ffprobe = process.env.FFPROBE ?? "ffprobe";
        const child = spawn(
          ffprobe,
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=nb_frames,duration,r_frame_rate,width,height",
            "-of",
            "json",
            cfg.video,
          ],
          { env: childEnv },
        );
        let out = "";
        child.stdout.on("data", (d) => {
          out += d;
        });
        child.on("close", () => {
          try {
            const stream = JSON.parse(out).streams?.[0] ?? {};
            const [num, den] = String(stream.r_frame_rate ?? "0/1")
              .split("/")
              .map(Number);
            resolvePromise({
              width: stream.width,
              height: stream.height,
              fps: den ? num / den : null,
              frames:
                stream.nb_frames && stream.nb_frames !== "N/A"
                  ? Number(stream.nb_frames)
                  : null,
              duration: Number(stream.duration),
            });
          } catch (e) {
            resolvePromise({ error: String(e.message ?? e) });
          }
        });
        child.on("error", (e) =>
          resolvePromise({ error: String(e.message ?? e) }),
        );
      });
      json(probed.error ? 400 : 200, probed);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/upload") {
      const kind =
        url.searchParams.get("kind") === "video" ? "video" : "comments";
      const raw = basename(
        url.searchParams.get("name") ?? `${kind}.bin`,
      ).replace(/[^\w.-]/g, "_");
      const target = join(
        workDir,
        "uploads",
        `${Date.now().toString(36)}-${raw}`,
      );
      const body = await readBody(req);
      writeFileSync(target, body);
      json(200, { path: target, bytes: body.length });
      return;
    }
    if (
      req.method === "POST" &&
      (url.pathname === "/api/preview" ||
        url.pathname === "/api/run" ||
        url.pathname === "/api/inspect" ||
        url.pathname === "/api/fetch")
    ) {
      if (active) {
        json(409, { error: `別のジョブが実行中です (${active})` });
        return;
      }
      let cfg = JSON.parse((await readBody(req, 1024 ** 2)).toString("utf8"));
      const isInspect = url.pathname === "/api/inspect";
      const isFetch = url.pathname === "/api/fetch";
      const isPreview = url.pathname === "/api/preview" || isInspect;
      let resumeId = null;
      if (isFetch && cfg.resumeJob) {
        const previous =
          jobs.get(cfg.resumeJob) ?? readJobRecord(cfg.resumeJob);
        if (!previous) {
          json(404, { error: "その実行が見つかりません" });
          return;
        }
        if (jobs.get(cfg.resumeJob)?.state === "running") {
          json(409, { error: "その実行はまだ走っています" });
          return;
        }
        resumeId = cfg.resumeJob;
        // continue with the recorded settings; only the cookie comes from now
        cfg = { ...previous.cfg, session: cfg.session };
      }
      const missing = [];
      if (isFetch) {
        if (!cfg.videoId) missing.push("動画ID");
      } else {
        if (!cfg.data || !existsSync(cfg.data))
          missing.push(`コメントJSON: ${cfg.data}`);
        if (!isPreview && (!cfg.video || !existsSync(cfg.video)))
          missing.push(`動画: ${cfg.video}`);
        if (!existsSync(childEnv.COMPOSITOR))
          missing.push("compositor バイナリ（要 cargo build --release）");
      }
      if (missing.length > 0) {
        json(400, { error: `見つかりません: ${missing.join(" / ")}` });
        return;
      }
      const job = startJob(
        isFetch
          ? "fetch"
          : isInspect
            ? "inspect"
            : isPreview
              ? "preview"
              : "encode",
        cfg,
        resumeId,
      );
      json(200, { job: job.id });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cancel") {
      const { job } = JSON.parse(
        (await readBody(req, 1024 ** 2)).toString("utf8"),
      );
      const target = jobs.get(job);
      if (target) {
        target.cancelled = true;
        try {
          if (target.proc?.pid) process.kill(-target.proc.pid, "SIGTERM");
          else target.proc?.kill("SIGTERM");
        } catch {}

        broadcast("failed", { job, error: "cancelled" });
      }
      json(200, { cancelled: Boolean(target) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      subscribers.add(res);
      req.on("close", () => subscribers.delete(res));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/jobs") {
      const jobsDir = join(workDir, "jobs");
      const rows = [];
      for (const entry of readdirSync(jobsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const record = readJobRecord(entry.name) ?? legacyRecord(entry.name);
        if (!record) continue;
        const live = jobs.get(entry.name);
        // a fetch (running or interrupted) reports its progress on disk
        let progress = record.progress ?? null;
        let commentsData = null;
        try {
          const commentsDir = join(jobPaths(entry.name).dir, "comments");
          const names = readdirSync(commentsDir);
          const stateFile = names.find((f) => f.endsWith(".state.json"));
          if (stateFile) {
            progress = JSON.parse(
              readFileSync(join(commentsDir, stateFile), "utf8"),
            );
          }
          // an interrupted fetch has the .jsonl but not the pipeline .json yet
          const json = names.find(
            (f) => f.endsWith(".json") && !f.endsWith(".state.json"),
          );
          const jsonl = names.find((f) => f.endsWith(".jsonl"));
          if (json || jsonl) {
            commentsData = {
              json: json ? join(commentsDir, json) : null,
              jsonl: jsonl ? join(commentsDir, jsonl) : null,
            };
          }
        } catch {
          // no fetched comments yet
        }
        rows.push({
          ...record,
          progress,
          comments: commentsData,
          // a record still marked running after a server restart was interrupted
          state: live
            ? live.state
            : record.state === "running"
              ? "interrupted"
              : record.state,
          active: Boolean(live),
          files: {
            ref: existsSync(jobPaths(entry.name).ref),
            cand: existsSync(jobPaths(entry.name).cand),
            output: existsSync(jobPaths(entry.name).output),
          },
        });
      }
      rows.sort((a, b) =>
        String(b.startedAt).localeCompare(String(a.startedAt)),
      );
      json(200, { jobs: rows.slice(0, 100) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/job/materialize") {
      const { job } = JSON.parse(
        (await readBody(req, 1024 ** 2)).toString("utf8"),
      );
      const dir = join(jobPaths(job).dir, "comments");
      if (!job || !existsSync(dir)) {
        json(404, { error: "この実行のコメントがありません" });
        return;
      }
      // tools/fetch-comments.mjs --materialize rebuilds <video>.json from the
      // .jsonl; no network, no session, so it works for interrupted runs.
      const child = spawn(
        node,
        [
          ...childHeapCap,
          join(toolsDir, "fetch-comments.mjs"),
          "--materialize",
          "--out",
          dir,
        ],
        { env: childEnv, cwd: resolve(".") },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += d;
      });
      child.stderr.on("data", (d) => {
        stderr += d;
      });
      const code = await new Promise((r) => child.on("close", r));
      const results = (() => {
        try {
          return JSON.parse(stdout.slice(stdout.indexOf("[")));
        } catch {
          return [];
        }
      })();
      const first = results.find((r) => !r.error);
      if (code !== 0 || !first) {
        json(400, {
          error: String(stderr).trim() || "コメントを復元できませんでした",
        });
        return;
      }
      console.log(`[${job}] materialized ${first.comments} comments`);
      json(200, first);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/job/delete") {
      const { job } = JSON.parse(
        (await readBody(req, 1024 ** 2)).toString("utf8"),
      );
      const dir = jobPaths(job).dir;
      if (jobs.get(job)?.state === "running") {
        json(409, { error: "実行中のジョブは削除できません" });
        return;
      }
      if (job && dir.startsWith(`${join(workDir, "jobs")}/`)) {
        rmSync(dir, { recursive: true, force: true });
        jobs.delete(job);
      }
      json(200, { deleted: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/frame") {
      const id = url.searchParams.get("job") ?? "";
      const job = jobs.get(id);
      const cand = job?.cand ?? jobPaths(id).cand;
      const file =
        url.searchParams.get("kind") === "ref"
          ? (job?.reference ?? jobPaths(id).ref)
          : cand;
      if (!file || !existsSync(file)) {
        json(404, { error: "no frame" });
        return;
      }
      res.writeHead(200, { "content-type": "image/png" });
      createReadStream(file).pipe(res);
      return;
    }
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      url.pathname === "/api/output"
    ) {
      const id = url.searchParams.get("job") ?? "";
      const job = jobs.get(id);
      const output = job?.output ?? jobPaths(id).output;
      if (!id || !existsSync(output)) {
        json(404, { error: "no output" });
        return;
      }
      const size = statSync(output).size;
      res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": size,
        "content-disposition": `attachment; filename="${basename(output)}"`,
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream(job.output).pipe(res);
      return;
    }
    json(404, { error: "not found" });
  } catch (e) {
    json(500, { error: String(e?.message ?? e) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`danmaku compositor webapp: http://127.0.0.1:${port}/`);
  console.log(
    `compositor: ${childEnv.COMPOSITOR} (${existsSync(childEnv.COMPOSITOR) ? "ok" : "未ビルド"})`,
  );
  console.log(`chromium:   ${childEnv.BAKE_CHROMIUM ?? "未検出"}`);
  console.log(`ffmpeg:     ${ffmpegBin ?? "PATH依存"}`);
  console.log(`work dir:   ${workDir}`);
  console.log(`child heap: ${childHeapMb} MB (70% of RAM)`);
});
process.on("SIGINT", () => {
  for (const job of jobs.values()) {
    try {
      if (job.proc?.pid) process.kill(-job.proc.pid, "SIGTERM");
    } catch {}
  }
  // Past runs stay on disk on purpose: they are the job history.
  process.exit(0);
});
