import { createHash } from "node:crypto";
import { Session } from "node:inspector";

import { describe, expect, it } from "vitest";
import type { IComment } from "@/@types";
import { defaultConfig } from "@/definition/config";
import { processMovableComment } from "@/utils/comment";

import {
  createCollision,
  createTimeline,
  FakeRenderer,
  generateCommentInstances,
  resetBenchState,
} from "../bench/helpers";

// Micro-benchmark for the movable-comment collision pass — the pass that dominates
// `new NiconiComments()` (and therefore the bake) for comment-heavy videos.
// The layout fingerprint is printed as well, so a change that speeds this up but
// moves a single comment is visible immediately.
const N = Number(process.env.BENCH_N ?? 2000);
const REPS = Number(process.env.BENCH_REPS ?? 5);

// The layout falls back to Math.random() when a lane is saturated, so pin it to a
// seeded PRNG: the printed fingerprint then stays comparable across runs and across
// code changes (any accidental layout change shows up as a different hash).
let seed = 0x2f6e2b1;
Math.random = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

resetBenchState();
const renderer = new FakeRenderer();
const comments = generateCommentInstances(N, renderer, "naka", 11);
for (let i = 0; i < comments.length; i += 1) {
  const comment = comments[i];
  if (!comment) continue;
  comment.comment.vpos = i * 5;
  comment.comment.long = i % 3 === 0 ? 300 : 1000;
}

const layout = () => {
  for (const c of comments) c.posY = -1;
  const timeline = createTimeline();
  const collision = createCollision();
  for (const c of comments) {
    processMovableComment(c, collision, timeline, false, defaultConfig);
  }
};

describe(`movable collision pass (${N} naka comments)`, () => {
  it("lay out", { timeout: 300000 }, async () => {
    // First layout on a fresh state: this is the fingerprint the gate compares.
    layout();
    const firstFingerprint = createHash("sha1")
      .update(
        comments
          .map((c: IComment) => `${c.comment.vpos}:${c.posY}:${c.comment.long}`)
          .join(","),
      )
      .digest("hex")
      .slice(0, 16);
    const times: number[] = [];
    for (let i = 0; i < REPS; i += 1) {
      const start = performance.now();
      layout();
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)] ?? 0;
    const fingerprint = createHash("sha1")
      .update(
        comments
          .map((c: IComment) => `${c.comment.vpos}:${c.posY}:${c.comment.long}`)
          .join(","),
      )
      .digest("hex")
      .slice(0, 16);
    if (process.env.BENCH_PROFILE) {
      const session = new Session();
      session.connect();
      const post = (method) =>
        new Promise((resolve) =>
          session.post(method, (err, res) => resolve(res ?? err)),
        );
      await post("Profiler.enable");
      await post("Profiler.start");
      layout();
      const stopped = await post("Profiler.stop");
      session.disconnect();
      const nodes = stopped.profile?.nodes ?? [];
      const rows = nodes
        .map((n) => ({
          name: n.callFrame?.functionName || "(anon)",
          where: `${String(n.callFrame?.url ?? "")
            .split("/")
            .slice(-2)
            .join("/")}:${n.callFrame?.lineNumber ?? -1}`,
          hits: n.hitCount ?? 0,
        }))
        .sort((a, b) => b.hits - a.hits);
      const total = rows.reduce((sum, row) => sum + row.hits, 0) || 1;
      console.log("profile (self samples):");
      for (const row of rows.slice(0, 14)) {
        console.log(
          `  ${String(row.hits).padStart(7)} ${((100 * row.hits) / total).toFixed(1).padStart(5)}%  ${row.name}  ${row.where}`,
        );
      }
    }
    console.log(
      `[naka ${N}] median ${median.toFixed(1)}ms  min ${times[0]?.toFixed(1)}ms  max ${times[times.length - 1]?.toFixed(1)}ms  first ${firstFingerprint}  last ${fingerprint}`,
    );
    expect(median).toBeGreaterThan(0);
  });
});
