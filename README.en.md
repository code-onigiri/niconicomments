# [niconicomments](https://xpadev.net/niconicomments/)

[![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/xpadev-net/niconicomments/blob/master/LICENSE)
[![CodeQL](https://github.com/xpadev-net/niconicomments/actions/workflows/codeql-analysis.yml/badge.svg?branch=master)](https://github.com/xpadev-net/niconicomments/actions/workflows/codeql-analysis.yml)
[![TypeDoc](https://github.com/xpadev-net/niconicomments/actions/workflows/typedoc.yml/badge.svg?branch=master)](https://github.com/xpadev-net/niconicomments/actions/workflows/typedoc.yml)

[[日本語](https://github.com/xpadev-net/niconicomments/blob/develop/README.md)]

Comment rendering library that is somewhat compatible with the official Nico Nico Douga player  
Reference： https://xpadev-net.github.io/niconicomments/  
Github： https://github.com/xpadev-net/niconicomments  
npm： https://www.npmjs.com/package/@xpadev-net/niconicomments

## Installation

```html
<script src="https://cdn.jsdelivr.net/npm/@xpadev-net/niconicomments@0.4.1/dist/bundle.js"></script>
```

or

```
npm i @xpadev-net/niconicomments
```

## Examples

```javascript
const canvas = document.getElementById("canvas");
const video = document.getElementById("video");
const req = await fetch("sample.json");
const res = await req.json();
const niconiComments = new NiconiComments(canvas, res);
//If video.ontimeupdate is used, the comments will be choppy due to the small number of calls.
setInterval(
  () => niconiComments.drawCanvas(video.currentTime * 100),
  10
);
```

## Offline compositing (bake comments into a video)

`tools/` renders comments over a video into an mp4 for batch use (instead of playing it in a browser). The comment layer is rasterised by this library on Chromium, so the output matches the player.

Requires Node.js, Chromium (`BAKE_CHROMIUM`), ffmpeg and Vulkan (for wgpu).

```bash
node tools/bake.mjs --data comments.json --out /tmp/bake --from 0 --to 86300
cd tools/compositor && cargo build --release
node tools/encode-windowed.mjs --manifest /tmp/bake/manifest.json \
  --input video.mp4 --output out.mp4 --overlay
```

A sprite is one PNG encode, and Chromium encodes PNGs on one thread, so `bake.mjs --pages N` rasterises over several Chromium processes and merges them (`encode-windowed.mjs` passes `min(3, cores-2)` by default). The merged result is byte-for-byte the same manifest and PNGs a single-page bake writes. `--seed N` pins the saturated-row placement, which makes two bakes of the same input comparable byte for byte. `--sprite-cache <dir>` reuses sprites that were rasterised before, so re-baking after adding a few comments takes seconds instead of minutes (a sprite only depends on the comment's text and style, not on where the layout puts it; the key is the library's own key plus the size it is drawn at, and the entries live under a hash of `dist/bundle.js`, so a library update invalidates them). The webapp uses `<work dir>/sprite-cache`, which can simply be deleted. `--segment-cache <dir>` extends the same idea to compositing: a window whose content did not change reuses the mp4 it produced last time. The key covers what the window looks like (the geometry plus what each comment is drawn as) and the identity of the video, the settings, the compositor and the library, so it needs the `spriteKeys` from `bake-meta.json` - without them a comment whose text changed inside the same box would look unchanged. The webapp uses `<work dir>/segment-cache`.

Comments can be fetched from niconico with `tools/fetch-comments.mjs` (past logs included; those need a logged-in `user_session` cookie, passed via `NICONICO_SESSION` or `--session-file`. It fetches in small batches and resumes where it stopped; if the session expires (EXPIRED_TOKEN/UNAUTHORIZED) it stops immediately, so refresh the cookie and re-run the same command). Fetching, materializing and listing stream the log, so memory stays constant even for millions of comments; the encoder shrinks --window automatically so a window stays inside both the GPU sprite limit (--sprite-budget-gb, 0.75GB by default) and the memory budget (70% of RAM by default, also its ceiling) and says so (tune with --window/--jobs/--inflight/--sprite-budget-gb/--mem-budget-gb). A bake whose inputs (comment JSON, canvas, range) are unchanged is reused automatically (--rebake forces a fresh one, --manifest uses an existing one). The compositor packs one window's sprites into a single texture array, so an oversized window takes the driver down on integrated GPUs (measured on an Intel Iris Xe: 4.75GB per window fails, 1.05-2.5GB works); tools started by the webapp also run with a heap cap of 70% of RAM.

```bash
node tools/fetch-comments.mjs --video sm9 --out ~/comments --max 20000
```

`node tools/webapp.mjs` serves a small local UI (comment fetching, frame preview with a pixel-diff check, run, download); a finished fetch is loaded into the comment-JSON field automatically, and past runs are listed (done, failed, cancelled, interrupted) and keeps their outputs on disk (resume an interrupted fetch with 再開, which continues the same run so its count keeps growing, or use 使う to load what was fetched so far — the .jsonl is rebuilt into the pipeline .json); `tools/pixel-gate.mjs` compares a composited frame against the library's own render (0 diff on real data).

When a frame saturates, the library picks fixed-comment positions with `Math.random()`, so independent instances disagree. The pipeline pins it with `--seed 1`, which makes a bake reproducible (same input, same output) and lets a re-bake reuse the windows whose content did not change (`--seed 0` keeps the library's own randomness, `--seed N` picks another fixed layout).

## Sample

[Sample](https://xpadev-net.github.io/niconicomments/sample/)

### For users who use this library for domestic use in Japan

This library may infringe on Dwango's patents depending on how it is used  
Please carefully review the following applicable patents and case law before using this library with caution.  
[JP,2006-333851](https://www.j-platpat.inpit.go.jp/c1800/PU/JP-2006-333851/7294651F33633E1EBF3DEC66FAE0ECAD878D19E1829C378FC81D26BBD0A4263B/10/en)  
[JP,2010-267283](https://www.j-platpat.inpit.go.jp/c1800/PU/JP-4734471/9085C128B7ED7D57F6C2F09D9BE4FCB496E638331DB9EC7ADE1E3A44999A3878/15/en)  
[JP,2018-202475](https://www.j-platpat.inpit.go.jp/c1800/PU/JP-6526304/D8AF77CFB92D96C785FEECBD690C53E2F9023F1739E7A5BBDAB588E2ECAC5316/15/en)  
[2018: Case No. Heisei 28 (wa) 38565, Patent Infringement Injunction, etc. Patent Right Civil Litigation](https://www.courts.go.jp/app/files/hanrei_jp/073/088073_hanrei.pdf)  
[2022: Heisei 30 (ne) 10077 Appeal for Patent Infringement Injunction, etc. Patent Right Civil Litigation](https://www.courts.go.jp/app/files/hanrei_jp/418/091418_hanrei.pdf)
