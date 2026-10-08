#!/usr/bin/env node
/**
 * Fetches the comments of one or more niconico videos, past logs included, and
 * writes them in the same shape tools/normalize-input.mjs consumes (the raw
 * nvcomment payload: pages of {vposMs, body, commands, no, postedAt, ...}).
 *
 * Flow (the public nvcomment API):
 *   1. POST https://www.nicovideo.jp/api/watch/v3_guest/{id}?actionTrackId=…  -> nvComment
 *      (server / params / threadKey); with --session it uses the logged-in
 *      /api/watch/v3/{id} instead.
 *   2. POST {server}/v1/threads. `additionals.when` returns the newest batch of
 *      comments at or before that time (no time window), so the log is walked
 *      backwards by stepping `when` below the oldest comment of each batch.
 *      Omitting `when`
 *      returns the player's sampled view (trunk + leaf + nicoru) instead, which is
 *      what --recent-only keeps.
 *
 * Past logs require a logged-in session: anonymous requests with `when` are
 * rejected with INVALID_TOKEN (the recent window still works anonymously).
 * The threadKey expires after ~10 minutes and is refreshed on demand.
 *
 * Usage:
 *   node tools/fetch-comments.mjs --video sm9 --out ./comments --max 20000
 *   node tools/fetch-comments.mjs --videos ids.txt --out ./comments --jobs 2
 *   node tools/fetch-comments.mjs --video sm9 --recent-only          # 直近のみ（匿名可）
 *
 * Options:
 *   --video <id>      repeatable; smXXXX / soXXXX / nmXXXX or a watch URL
 *   --videos <file>   file with one id (or URL) per line
 *   --out <dir>       output directory (default: ./comments)
 *   --max <n>         stop after n comments per video (default: 300000)
 *   --since <unix|ISO> stop walking when the log reaches this time
 *   --interval <ms>   minimum delay between requests (default 1100; the server
 *                     allows ~60 requests/minute, so do not go below ~1000)
 *   --jobs <n>        videos fetched in parallel (default: 1; be polite)
 *   --session <value> the user_session cookie value; also read from
 *                     --session-file, NICONICO_SESSION or
 *                     ~/.config/niconicomments/session
 *   --recent-only     only the recent window, no `when` walk (works anonymously)
 *   --fresh           ignore an existing .jsonl/.state.json and start over
 *                     (a walk resumes automatically, because the full log of a
 *                     busy video takes hours: ~250-500 comments per request)
 *   --quiet           only print the final summary
 *
 * Each video writes `<id>.jsonl` (append-only log, crash-safe), `<id>.state.json`
 * (the next `when`) and `<id>.json` (the shape tools/normalize-input.mjs reads).
 *
 * Only comments the API serves to the caller are fetched, at a deliberately slow
 * rate. Respect the terms of service of the service you are talking to.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const opt = new Map();
const videos = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--video") videos.push(argv[i + 1]);
  else if (argv[i].startsWith("--")) opt.set(argv[i].slice(2), argv[i + 1]);
}
const listFile = opt.get("videos");
if (listFile) {
  for (const line of readFileSync(listFile, "utf8").split("\n")) {
    const id = line.trim();
    if (id && !id.startsWith("#")) videos.push(id);
  }
}
const materializeOnly = argv.includes("--materialize");
if (videos.length === 0 && !materializeOnly) {
  console.error(
    "usage: node tools/fetch-comments.mjs --video sm9 [--video sm46647529] | --videos ids.txt [--out dir] [--max n] [--interval ms] [--jobs n] [--session <user_session>] [--recent-only] [--fresh] [--materialize]",
  );
  process.exit(2);
}
const outDir = resolve(opt.get("out") ?? "comments");
const maxComments = Number(opt.get("max") ?? 300000);
const intervalMs = Math.max(500, Number(opt.get("interval") ?? 1100));
const jobs = Math.max(1, Number(opt.get("jobs") ?? 1));
const sessionFile =
  opt.get("session-file") ??
  process.env.NICONICO_SESSION_FILE ??
  join(homedir(), ".config", "niconicomments", "session");
const session = (() => {
  if (opt.get("session")) return String(opt.get("session")).trim();
  if (process.env.NICONICO_SESSION) return process.env.NICONICO_SESSION.trim();
  try {
    // `user_session=...` or just the value; one line.
    const raw = readFileSync(sessionFile, "utf8").trim();
    return raw.replace(/^user_session=/, "").split(/[;\s]/)[0];
  } catch {
    return null;
  }
})();
const recentOnly = argv.includes("--recent-only");
const resume = !argv.includes("--fresh");
const since = (() => {
  const raw = opt.get("since");
  if (!raw) return null;
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber))
    return asNumber > 1e11 ? Math.floor(asNumber / 1000) : asNumber;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
})();
const quiet = argv.includes("--quiet");
mkdirSync(outDir, { recursive: true });

const log = (message) => {
  if (!quiet) console.error(message);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "https://www.nicovideo.jp/watch/sm9?foo" / "sm9" / "so123" -> "sm9" */
const videoIdOf = (input) => {
  const match = /(?:^|\/)((?:sm|so|nm|nv)\d+)/.exec(String(input));
  return match ? match[1] : null;
};

const actionTrackId = () =>
  `${Math.random().toString(36).slice(2, 12)}_${Math.floor(1e12 + Math.random() * 9e12)}`;

/**
 * The session may arrive as `user_session=<value>` (DevTools "copy as cURL"
 * style) or as the bare value (which itself looks like
 * `user_session_<userId>_<token>` — that whole string is what niconico stores as
 * the `user_session` cookie value, verified against the API).
 */
const cookieHeader = (raw) => {
  const value = String(raw).trim();
  if (!value) return null;
  if (value.includes("=")) return value;
  return `user_session=${value}`;
};
const cookie = session ? cookieHeader(session) : null;

const headers = (extra = {}) => ({
  "x-frontend-id": "6",
  "x-frontend-version": "0",
  "x-client-os-type": "others",
  referer: "https://www.nicovideo.jp/",
  origin: "https://www.nicovideo.jp",
  "x-niconico-language": "ja-jp",
  ...(cookie ? { cookie } : {}),
  ...extra,
});

const requestJson = async (url, init, { retries = 4 } = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(url, init);
    const text = await res.text();
    if (res.ok) {
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`${url} returned non-JSON: ${text.slice(0, 200)}`);
      }
    }
    // An expired/rotated/missing session never fixes itself: retrying or walking
    // on to the next video would just burn requests, so mark it fatal. The API
    // says EXPIRED_TOKEN / INVALID_TOKEN / UNAUTHORIZED here.
    const errorCode = text.match(/"errorCode":"([^"]+)"/)?.[1];
    const authFailure =
      (errorCode !== undefined && /TOKEN|UNAUTHORIZED/i.test(errorCode)) ||
      res.status === 401 ||
      res.status === 403;
    const retryable = !authFailure && (res.status === 429 || res.status >= 500);
    if (!retryable || attempt >= retries) {
      const error = new Error(
        `${url} -> HTTP ${res.status}: ${text.slice(0, 200)}`,
      );
      if (authFailure) {
        error.fatal = true;
        error.message = `セッションが無効または期限切れです (${errorCode ?? res.status})。user_session を更新して同じコマンドで再実行してください（取得済みの分はそのまま残り、続きから再開します）`;
      }
      throw error;
    }
    const wait = intervalMs * 2 ** (attempt + 1);
    log(`  HTTP ${res.status}; retrying in ${wait}ms`);
    await sleep(wait);
  }
};

/** nvComment: {server, params, threadKey}. `v3_guest` serves the recent comments
 *  anonymously; past logs (`when`) need the logged-in `v3` endpoint's key. */
const resolveNvComment = async (videoId) => {
  const endpoint = session
    ? `https://www.nicovideo.jp/api/watch/v3/${videoId}`
    : `https://www.nicovideo.jp/api/watch/v3_guest/${videoId}`;
  const guest = await requestJson(
    `${endpoint}?actionTrackId=${actionTrackId()}`,
    {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: "{}",
    },
  );
  const nvComment = guest?.data?.comment?.nvComment;
  if (process.env.DEBUG_FETCH) {
    log(
      `  resolved nvComment via ${session ? "v3 (session)" : "v3_guest"}: viewer=${guest?.data?.viewer?.id ?? "none"} status=${guest?.meta?.status} ck=${cookie ? `${cookie.slice(0, 24)}…len${cookie.length}` : "no"} server=${nvComment?.server}`,
    );
  }
  if (!nvComment?.server || !nvComment?.params) {
    throw new Error(
      `${videoId}: no nvComment in the response (deleted, private, or needs --session?)`,
    );
  }
  // The thread keeps comments from the whole life of the content, so the video
  // metadata is what tells a comment apart from an earlier version of the page.
  nvComment.registeredAt = guest?.data?.video?.registeredAt ?? null;
  nvComment.duration = guest?.data?.video?.duration ?? null;
  nvComment.title = guest?.data?.video?.title ?? null;
  return nvComment;
};

/** The threadKey expires after ~10 minutes; refresh it without losing params. */
const refreshThreadKey = async (videoId, nvComment) => {
  const res = await requestJson(
    `https://nvapi.nicovideo.jp/v1/comment/keys/thread?videoId=${videoId}`,
    { headers: headers({ "content-type": "application/json" }) },
  );
  const threadKey = res?.data?.threadKey;
  if (threadKey) nvComment.threadKey = threadKey;
  return Boolean(threadKey);
};

const fetchPage = async (nvComment, when) => {
  const additionals = { res_from: -1000 };
  // `when` asks for the newest comments at or before that time; omitting it
  // returns the player's sampled view (trunk + leaf + nicoru) instead of the log.
  if (when !== null) additionals.when = Math.floor(when);
  if (process.env.DEBUG_FETCH) {
    log(
      `  POST ${nvComment.server}/v1/threads additionals=${JSON.stringify(additionals)} targets=${JSON.stringify(nvComment.params?.targets)} keyLen=${String(nvComment.threadKey).length} ck=${cookie ? "yes" : "no"}`,
    );
  }
  return requestJson(`${nvComment.server}/v1/threads`, {
    method: "POST",
    headers: headers({ "content-type": "text/plain;charset=UTF-8" }),
    body: JSON.stringify({
      params: nvComment.params,
      threadKey: nvComment.threadKey,
      additionals,
    }),
  });
};

const postedAtSeconds = (comment) =>
  Math.floor(Date.parse(comment.postedAt) / 1000);

/**
 * Walks a `.jsonl` line by line with one fixed buffer. Comment logs reach into
 * the millions of lines, so neither the file nor the parsed comments are ever
 * held whole in memory (that is what used to take the whole machine down).
 */
const forEachJsonlLine = (path, fn) => {
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(1 << 20);
  let carry = Buffer.alloc(0);
  try {
    for (;;) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      // Buffer.concat keeps multi-byte characters intact across reads
      const chunk =
        carry.length > 0
          ? Buffer.concat([carry, buf.subarray(0, read)])
          : Buffer.from(buf.subarray(0, read));
      let start = 0;
      let index = chunk.indexOf(0x0a);
      while (index >= 0) {
        if (index > start) fn(chunk.toString("utf8", start, index));
        start = index + 1;
        index = chunk.indexOf(0x0a, start);
      }
      carry = Buffer.from(chunk.subarray(start));
    }
    if (carry.length > 0) fn(carry.toString("utf8"));
  } finally {
    closeSync(fd);
  }
};

// ponytail: sliding dedup window. A duplicate can only show up around a batch
// boundary or after a resume, so a fixed window covers it; raise the limit if a
// log file ever proves otherwise.
const recentIds = (limit = 4096) => {
  const ids = new Set();
  const order = [];
  return {
    has: (id) => ids.has(id),
    add: (id) => {
      ids.add(id);
      order.push(id);
      if (order.length > limit) ids.delete(order.shift());
    },
  };
};

/** Comment counts per fork plus the time bounds, read straight off the file. */
const scanJsonl = (path, before = null) => {
  const byFork = new Map();
  const ids = recentIds();
  let comments = 0;
  let duplicates = 0;
  let beforeCount = 0;
  let first = null;
  let last = null;
  let vposMin = null;
  let vposMax = null;
  forEachJsonlLine(path, (line) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // a line cut in half by an interrupted write
    }
    if (parsed.id !== undefined) {
      if (ids.has(parsed.id)) {
        duplicates += 1;
        return;
      }
      ids.add(parsed.id);
    }
    const fork = parsed.fork ?? "main";
    const bucket = byFork.get(fork) ?? { fork, id: parsed.no, commentCount: 0 };
    bucket.commentCount += 1;
    byFork.set(fork, bucket);
    comments += 1;
    const at = postedAtSeconds(parsed);
    if (!Number.isFinite(at)) return;
    if (first === null || at < first) first = at;
    if (last === null || at > last) last = at;
    if (before !== null && at < before) beforeCount += 1;
    if (Number.isFinite(parsed.vposMs)) {
      if (vposMin === null || parsed.vposMs < vposMin) vposMin = parsed.vposMs;
      if (vposMax === null || parsed.vposMs > vposMax) vposMax = parsed.vposMs;
    }
  });
  return {
    byFork,
    comments,
    duplicates,
    first,
    last,
    beforeCount,
    vposMin,
    vposMax,
  };
};

/**
 * Streams the `.jsonl` into the JSON the compositor reads: one filtered pass per
 * fork, constant memory, byte-identical to the previous whole-array stringify.
 */
const writeCommentsJson = (dir, videoId, byFork) => {
  const jsonlPath = join(dir, `${videoId}.jsonl`);
  const forks = [...byFork.keys()].sort();
  const fd = openSync(join(dir, `${videoId}.json`), "w");
  let comments = 0;
  try {
    writeSync(fd, "[");
    forks.forEach((fork, index) => {
      const bucket = byFork.get(fork);
      if (index > 0) writeSync(fd, ",");
      writeSync(
        fd,
        `{"fork":${JSON.stringify(fork)},"id":${JSON.stringify(bucket.id ?? null)},"commentCount":${bucket.commentCount},"comments":[`,
      );
      let first = true;
      const ids = recentIds();
      forEachJsonlLine(jsonlPath, (line) => {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if ((parsed.fork ?? "main") !== fork) return;
        if (parsed.id !== undefined) {
          if (ids.has(parsed.id)) return;
          ids.add(parsed.id);
        }
        const { fork: _fork, ...comment } = parsed;
        writeSync(fd, `${first ? "" : ","}${JSON.stringify(comment)}`);
        first = false;
        comments += 1;
      });
      writeSync(fd, "]}");
    });
    writeSync(fd, "]\n");
  } finally {
    closeSync(fd);
  }
  return { pages: forks.map((fork) => ({ ...byFork.get(fork) })), comments };
};

/** Turns one `.jsonl` (a finished or interrupted fetch) into that JSON. */
const materializeVideo = (dir, videoId) => {
  const jsonlPath = join(dir, `${videoId}.jsonl`);
  if (!existsSync(jsonlPath)) return { videoId, error: "no .jsonl on disk" };
  const { byFork, comments } = scanJsonl(jsonlPath);
  if (comments === 0) return { videoId, error: "nothing to materialize" };
  writeCommentsJson(dir, videoId, byFork);
  return { videoId, comments, file: join(dir, `${videoId}.json`) };
};

/**
 * Pages backwards through the comments: each response carries the newest batch
 * at or before `when`, so the oldest postedAt of that batch becomes the next
 * `when` — every batch lands strictly below the previous one, nothing skipped.
 */
const fetchVideo = async (videoId) => {
  const nvComment = await resolveNvComment(videoId);
  const byFork = new Map();
  const seen = recentIds();
  const jsonlPath = join(outDir, `${videoId}.jsonl`);
  const statePath = join(outDir, `${videoId}.state.json`);
  const pending = [];
  // `when` returns the newest batch at or before that time, so the raw log is
  // reached by stepping below the oldest comment of each batch, starting at now.
  // Omitting `when` returns the player's sampled view, which --recent-only keeps.
  let when = recentOnly ? null : Math.floor(Date.now() / 1000);
  let requests = 0;
  let keyResolvedAt = Date.now();
  // Set once a batch brings nothing older: the whole log is in hand.
  let complete = false;
  // Safety net: consecutive batches that brought nothing new.
  let stalls = 0;
  const persist = () => {
    if (pending.length > 0) appendFileSync(jsonlPath, pending.join(""));
    pending.length = 0;
    const fetched = [...byFork.values()].reduce(
      (sum, b) => sum + b.commentCount,
      0,
    );
    writeFileSync(
      statePath,
      `${JSON.stringify(
        {
          videoId,
          nextWhen: when,
          comments: fetched,
          requests,
          updatedAt: new Date().toISOString(),
        },
        null,
        1,
      )}\n`,
    );
  };

  if (resume && existsSync(jsonlPath)) {
    // counts only — the comments stay on disk (that is the whole point)
    const scanned = scanJsonl(jsonlPath);
    for (const [fork, bucket] of scanned.byFork) byFork.set(fork, bucket);
    if (existsSync(statePath)) {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      if (Number.isFinite(state.nextWhen)) when = state.nextWhen;
    }
    log(
      `  resuming ${videoId}: ${scanned.comments} comments, nextWhen=${when}${scanned.duplicates > 0 ? ` (${scanned.duplicates} duplicate lines skipped)` : ""}`,
    );
  } else {
    writeFileSync(jsonlPath, "");
  }

  for (;;) {
    let page;
    try {
      page = await fetchPage(nvComment, when);
    } catch (error) {
      if (requests > 0 && Date.now() - keyResolvedAt > 8 * 60 * 1000) {
        log("  refreshing the thread key");
        await refreshThreadKey(videoId, nvComment);
        keyResolvedAt = Date.now();
        continue;
      }
      throw error;
    }
    requests += 1;
    const threads = page?.data?.threads ?? [];
    if (threads.length === 0) {
      complete = true;
      break;
    }

    let added = 0;
    // Oldest comment of the batch, duplicates included: that is the timestamp
    // the next step has to reach below.
    let oldest = Infinity;
    for (const thread of threads) {
      const fork = thread.fork ?? "main";
      const bucket = byFork.get(fork) ?? {
        fork,
        id: thread.id,
        commentCount: 0,
      };
      for (const comment of thread.comments ?? []) {
        const at = postedAtSeconds(comment);
        if (Number.isFinite(at)) oldest = Math.min(oldest, at);
        if (seen.has(comment.id)) continue;
        seen.add(comment.id);
        bucket.commentCount += 1;
        added += 1;
        pending.push(`${JSON.stringify({ fork, ...comment })}\n`);
      }
      byFork.set(fork, bucket);
    }
    const total = [...byFork.values()].reduce(
      (sum, b) => sum + b.commentCount,
      0,
    );
    log(
      `  ${videoId}: ${total} comments (${requests} requests, oldest ${Number.isFinite(oldest) ? new Date(oldest * 1000).toISOString() : "-"})`,
    );

    // No comments (or none with a timestamp) below the boundary: the log ends here.
    if (!Number.isFinite(oldest)) {
      log(`  ${videoId}: reached the beginning of the log`);
      complete = true;
      break;
    }
    // Step to the oldest second of this batch (inclusive): comments sharing that
    // second may sit on both sides of a chunk boundary, and asking inclusively
    // gives them back on the next page. When the page brought nothing new the
    // boundary did not move, so drop a second to keep making progress.
    when = Math.floor(oldest) - (added === 0 ? 1 : 0);
    if (added === 0) {
      stalls += 1;
      if (stalls > 5) {
        log(`  ${videoId}: no older comments are being served; stopping`);
        break;
      }
    } else {
      stalls = 0;
    }
    persist();
    if (total >= maxComments) break;
    if (recentOnly) break;
    if (since !== null && when <= since) break;
    await sleep(intervalMs);
  }

  persist();

  const written = writeCommentsJson(outDir, videoId, byFork);
  // Comments that predate the video entry belong to an earlier version of the
  // page (a replaced upload, or the series the video was split from); the stats
  // come back from a streaming pass over the file, not from memory.
  const registered = nvComment.registeredAt
    ? Date.parse(nvComment.registeredAt) / 1000
    : null;
  const stats = scanJsonl(jsonlPath, registered);
  if (stats.beforeCount > 0) {
    log(
      `  ${videoId}: ${stats.beforeCount} comments predate the video entry (${nvComment.registeredAt}) - they are not from the current video`,
    );
  }
  return {
    videoId,
    comments: written.comments,
    forks: written.pages
      .map((page) => `${page.fork}:${page.commentCount}`)
      .join(" "),
    requests,
    complete,
    video: {
      title: nvComment.title,
      duration: nvComment.duration,
      registeredAt: nvComment.registeredAt,
    },
    beforeRegistration: stats.beforeCount,
    first:
      stats.first === null ? null : new Date(stats.first * 1000).toISOString(),
    last:
      stats.last === null ? null : new Date(stats.last * 1000).toISOString(),
    vpos: stats.vposMin === null ? null : [stats.vposMin, stats.vposMax],
    file: join(outDir, `${videoId}.json`),
  };
};

const ids = [...new Set(videos.map(videoIdOf).filter(Boolean))];

if (materializeOnly) {
  const targets =
    ids.length > 0
      ? ids
      : readdirSync(outDir)
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => f.slice(0, -".jsonl".length));
  const results = targets.map((videoId) => materializeVideo(outDir, videoId));
  for (const r of results) {
    log(
      r.error
        ? `  ${r.videoId}: ${r.error}`
        : `  ${r.videoId}: ${r.comments} comments -> ${r.file}`,
    );
  }
  console.log(JSON.stringify(results, null, 1));
  process.exit(results.some((r) => r.error) ? 1 : 0);
}
const unknown = videos.filter((v) => !videoIdOf(v));
if (unknown.length > 0)
  console.error(`動画IDを解釈できません: ${unknown.join(", ")}`);

const results = [];
let next = 0;
let aborted = null;
const lane = async () => {
  while (!aborted && next < ids.length) {
    const id = ids[next];
    next += 1;
    log(`fetching ${id}`);
    try {
      results.push(await fetchVideo(id));
    } catch (error) {
      const message = String(error.message ?? error);
      results.push({
        videoId: id,
        error: message,
        ...(error.fatal ? { fatal: true } : {}),
      });
      console.error(`${id}: ${message}`);
      if (error.fatal) {
        aborted ??= message;
        break;
      }
    }
    if (!aborted && next < ids.length) await sleep(intervalMs);
  }
};
await Promise.all(Array.from({ length: Math.min(jobs, ids.length) }, lane));

console.log(JSON.stringify(results, null, 1));
if (aborted) console.error(`中断しました: ${aborted}`);
const failed = results.filter((r) => r.error).length;
if (failed > 0) process.exit(1);
