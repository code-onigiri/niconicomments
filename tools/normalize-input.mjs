#!/usr/bin/env node
/**
 * Normalises foreign comment exports into the library's `formatted` shape.
 *
 * The library's `formatted` parser validates with valibot, but every field is
 * optional with a default (`vpos: 0`, `content: ""`), so a payload it does not
 * actually understand parses "successfully" into vpos 0 blank comments — which
 * shows up much later as "no comments at this vpos". This module detects the
 * common export shapes before the library sees them and converts them, or says
 * loudly that it does not know the shape.
 *
 * Supported today:
 *   - library `formatted` ({id, vpos, content, date, date_usec, owner, premium, mail})
 *   - `vposMs` exports ({vposMs, body, commands, no, postedAt, isPremium, ...}),
 *     optionally wrapped as pages ([{commentCount, comments: [...]}, ...])
 *   - `legacy` ({chat: {...}}) and other library formats pass through with their
 *     own `format` name.
 *
 * Self-check: node tools/normalize-input.mjs --selftest
 */
const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Page objects and single-object wrappers are unwrapped to a flat entry list. */
const flatten = (input) => {
  if (Array.isArray(input)) {
    if (
      input.length > 0 &&
      input.every((entry) => isRecord(entry) && Array.isArray(entry.comments))
    ) {
      return input.flatMap((entry) => entry.comments);
    }
    return input;
  }
  if (isRecord(input)) {
    for (const key of ["comments", "data", "chat", "items", "list"]) {
      if (Array.isArray(input[key])) return input[key];
    }
  }
  return null;
};

const looksLikeVposMs = (entry) =>
  isRecord(entry) &&
  ("vposMs" in entry || "vpos_ms" in entry) &&
  ("body" in entry || "content" in entry || "commands" in entry);

const looksLikeFormatted = (entry) =>
  isRecord(entry) && "vpos" in entry && ("content" in entry || "mail" in entry);

const looksLikeLegacy = (entry) => isRecord(entry) && isRecord(entry.chat);

const vposMsToFormatted = (entries) =>
  entries.map((entry, index) => {
    const ms = Number(entry.vposMs ?? entry.vpos_ms);
    const posted = Date.parse(String(entry.postedAt ?? entry.posted_at ?? ""));
    const no = Number(entry.no ?? entry.id);
    return {
      id: Number.isFinite(no) ? no : index,
      vpos: Number.isFinite(ms) ? Math.round(ms / 10) : 0,
      content: String(entry.body ?? entry.content ?? ""),
      date: Number.isFinite(posted) ? Math.floor(posted / 1000) : 0,
      date_usec: Number.isFinite(posted) ? (posted % 1000) * 1000 : 0,
      owner: entry.isOwner === true || entry.source === "owner",
      premium: entry.isPremium === true,
      mail: Array.isArray(entry.commands ?? entry.mail)
        ? (entry.commands ?? entry.mail).map(String)
        : [],
      is_my_post: entry.isMyPost === true,
    };
  });

/**
 * @param {unknown} input parsed JSON
 * @returns {{format: string, comments: unknown[], detected: string, notes: string[]}}
 */
export const normalizeInput = (input) => {
  const entries = flatten(input);
  if (!entries || entries.length === 0) {
    return {
      format: "empty",
      comments: [],
      detected: "empty",
      notes: ["コメント配列が見つかりません（空、または未対応の入れ子）"],
    };
  }
  if (entries.every(looksLikeVposMs)) {
    const comments = vposMsToFormatted(entries);
    const maxVpos = comments.reduce((max, c) => Math.max(max, c.vpos), 0);
    return {
      format: "formatted",
      comments,
      detected: "vposMs export (vposMs/body/commands)",
      notes:
        maxVpos === 0
          ? ["vposMs が全て 0 でした（データを確認してください）"]
          : [],
    };
  }
  if (entries.some(looksLikeFormatted)) {
    if (entries.every((e) => isRecord(e) && e.vpos === 0 && !e.content)) {
      return {
        format: "formatted",
        comments: entries,
        detected: "formatted (all vpos 0 / empty content?)",
        notes: [
          "全コメントが vpos 0・本文空です。形式が違う可能性があります（--format で明示してください）",
        ],
      };
    }
    return {
      format: "formatted",
      comments: entries,
      detected: "formatted",
      notes: [],
    };
  }
  if (entries.every(looksLikeLegacy)) {
    return {
      format: "legacy",
      comments: entries,
      detected: "legacy (chat)",
      notes: [],
    };
  }
  return {
    format: "formatted",
    comments: entries,
    detected: "unknown",
    notes: [
      "vpos/content/vposMs/chat のいずれも見つかりません。--format で入力形式を指定してください",
    ],
  };
};

const selftest = () => {
  const checks = [];
  const assert = (name, condition, detail) => {
    checks.push({ name, ok: Boolean(condition), detail });
  };

  const exported = normalizeInput([
    {
      commentCount: 2,
      comments: [
        {
          vposMs: 140500,
          body: "喧嘩を売る",
          commands: ["big", "shita"],
          no: 181474,
          postedAt: "2026-10-07T12:43:36+09:00",
          isPremium: false,
        },
      ],
    },
    {
      commentCount: 1,
      comments: [
        {
          vposMs: 0,
          body: "あ",
          commands: [],
          no: 1,
          postedAt: "2026-10-04T12:17:33.000Z",
        },
      ],
    },
  ]);
  assert(
    "vposMs export detected",
    exported.detected.startsWith("vposMs"),
    exported.detected,
  );
  assert(
    "vpos converted ms->centiseconds",
    exported.comments[0].vpos === 14050,
    exported.comments[0].vpos,
  );
  assert(
    "content mapped from body",
    exported.comments[0].content === "喧嘩を売る",
    exported.comments[0].content,
  );
  assert(
    "mail mapped from commands",
    exported.comments[0].mail.join(",") === "big,shita",
    exported.comments[0].mail.join(","),
  );
  assert(
    "pages flattened",
    exported.comments.length === 2,
    exported.comments.length,
  );
  assert(
    "date from ISO",
    exported.comments[1].date ===
      Math.floor(Date.parse("2026-10-04T12:17:33.000Z") / 1000),
    exported.comments[1].date,
  );

  const formatted = normalizeInput([
    {
      id: 1,
      vpos: 100,
      content: "x",
      date: 1,
      date_usec: 2,
      owner: false,
      premium: false,
      mail: ["ue"],
    },
  ]);
  assert(
    "formatted passthrough",
    formatted.detected === "formatted" && formatted.comments[0].vpos === 100,
    formatted.detected,
  );

  const legacy = normalizeInput([
    { chat: { content: "x", vpos: "100", mail: "ue" } },
  ]);
  assert("legacy passthrough", legacy.format === "legacy", legacy.format);

  const unknown = normalizeInput([{ foo: 1 }, { bar: 2 }]);
  assert(
    "unknown shape reported",
    unknown.detected === "unknown" && unknown.notes.length === 1,
    unknown.detected,
  );

  const empty = normalizeInput({ commentCount: 0, comments: [] });
  assert("empty reported", empty.detected === "empty", empty.detected);

  const bad = normalizeInput([
    {
      id: 1,
      vpos: 0,
      content: "",
      date: 0,
      date_usec: 0,
      owner: false,
      premium: false,
      mail: [],
    },
  ]);
  assert(
    "degenerate formatted flagged",
    bad.notes.length === 1,
    bad.notes.join("|"),
  );

  for (const check of checks) {
    console.log(
      `${check.ok ? "PASS" : "FAIL"} ${check.name}${check.ok ? "" : ` (${check.detail})`}`,
    );
  }
  const failed = checks.filter((c) => !c.ok).length;
  console.log(
    `selftest ${failed === 0 ? "OK" : `FAILED (${failed})`} (${checks.length} checks)`,
  );
  process.exit(failed === 0 ? 0 : 1);
};

if (process.argv.includes("--selftest")) selftest();
