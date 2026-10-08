# [niconicomments](https://xpadev.net/niconicomments/)

[![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/xpadev-net/niconicomments/blob/master/LICENSE)
[![CodeQL](https://github.com/xpadev-net/niconicomments/actions/workflows/codeql-analysis.yml/badge.svg?branch=master)](https://github.com/xpadev-net/niconicomments/actions/workflows/codeql-analysis.yml)
[![TypeDoc](https://github.com/xpadev-net/niconicomments/actions/workflows/typedoc.yml/badge.svg?branch=master)](https://github.com/xpadev-net/niconicomments/actions/workflows/typedoc.yml)

[[English](https://github.com/xpadev-net/niconicomments/blob/develop/README.en.md)]

ニコニコ動画の公式プレイヤー互換の高パフォーマンスなコメント描画ライブラリ  
High peformance High compatibility comment drawing library  
Reference： https://xpadev-net.github.io/niconicomments/  
Github： https://github.com/xpadev-net/niconicomments  
npm： https://www.npmjs.com/package/@xpadev-net/niconicomments


## Installation

CDN から読み込む場合は、可変エイリアスではなく固定バージョンを指定してください。

```html
<script src="https://cdn.jsdelivr.net/npm/@xpadev-net/niconicomments@0.4.1/dist/bundle.js"></script>
```

or

```shell
npm i @xpadev-net/niconicomments
```

npm で読み込む場合:

```javascript
import NiconiComments from "@xpadev-net/niconicomments";
```

## Examples

```javascript
const canvas = document.getElementById("canvas");
const video = document.getElementById("video");
const req = await fetch("sample.json");
const res = await req.json();
const niconiComments = new NiconiComments(canvas, res);
//video.ontimeupdateを使用すると、呼び出し回数の関係でコメントカクつく
let animationFrameId = null;

const stopDrawing = () => {
  if (animationFrameId === null) return;
  cancelAnimationFrame(animationFrameId);
  animationFrameId = null;
};

const draw = () => {
  animationFrameId = null;
  niconiComments.drawCanvas(video.currentTime * 100);
  if (!video.paused && document.visibilityState !== "hidden") {
    animationFrameId = requestAnimationFrame(draw);
  }
};

const startDrawing = () => {
  if (animationFrameId === null && document.visibilityState !== "hidden") {
    animationFrameId = requestAnimationFrame(draw);
  }
};

video.addEventListener("play", startDrawing);
video.addEventListener("pause", () => {
  stopDrawing();
  niconiComments.drawCanvas(video.currentTime * 100);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" || video.paused) {
    stopDrawing();
  } else {
    startDrawing();
  }
});
```

## オフライン合成（コメントを焼き込んだ動画を作る）

`tools/` に、動画とコメントを合成して mp4 を書き出すツールがあります（ブラウザ再生ではなく一括書き出し用）。コメントの描画は Chromium 上のこのライブラリ自身が行うため、出力はプレイヤーと同一です。

必要なもの: Node.js、Chromium（`BAKE_CHROMIUM`）、ffmpeg、Vulkan（wgpu 用）

```bash
node tools/bake.mjs --data comments.json --out /tmp/bake --from 0 --to 86300
cd tools/compositor && cargo build --release
node tools/encode-windowed.mjs --manifest /tmp/bake/manifest.json \
  --input video.mp4 --output out.mp4 --overlay
```

スプライトの PNG 圧縮は Chromium のページで1スレッドなので、`bake.mjs` に `--pages N` を渡すと複数の Chromium に分けて焼き、マージします（`encode-windowed.mjs` が既定で `min(3, CPUコア数-2)` を渡します。マージ結果は1ページで焼いたものとマニフェスト・PNG とも**バイト単位で同一**です）。`--seed N` を渡すと飽和時の配置を固定でき、同じ入力のベイクをバイト単位で比較できます。`--sprite-cache <dir>` を渡すと焼いたスプライトを再利用するので、コメントを少し足して焼き直す場合の2回目以降は数十秒で終わります（スプライトはコメントの文字とスタイルだけで決まるため、レイアウトがずれても再利用できます。鍵はライブラリのキー＋描画サイズで、`dist/bundle.js` のハッシュごとに分けるのでライブラリを更新すると自動で無効化されます。webapp は `ワークディレクトリ/sprite-cache` を使い、消せば作り直します）。`--segment-cache <dir>` は同じ考え方を合成側に広げたもので、内容が変わっていない窓は前回の mp4 をそのまま使います（窓の見た目＝コメントの位置情報＋各コメントが何として描かれるか、に加えて動画・設定・コンポジタとライブラリの同一性を鍵にします。`bake-meta.json` の `spriteKeys` が無いと、同じ大きさのまま文字だけ変わったコメントを見逃すため、無い場合は使いません）。webapp は `ワークディレクトリ/segment-cache` を使います。

コメントは `tools/fetch-comments.mjs` でニコニコから取得できます（過去ログ対応。過去ログはログイン済みの `user_session` cookie が必要で、`NICONICO_SESSION` か `--session-file` で渡します。少量ずつ取得し、途中で止めても続きから再開します。セッションが切れると (EXPIRED_TOKEN/UNAUTHORIZED) その場で中断するので、cookie を更新して同じコマンドを再実行してください）。取得・復元・一覧表示はログをストリーミング処理するのでメモリ使用量は一定です（数百万件でも数十MB）。エンコードは 1ウィンドウのスプライト量が上限（`--sprite-budget-gb`、既定 0.75GB）とメモリ予算（既定・上限とも **RAMの70%**）を超えないよう `--window` を自動で縮小し、その旨を警告します。コンポジタは1ウィンドウのスプライトを1つのテクスチャ配列にまとめるため、内蔵GPUでは大きすぎるウィンドウがドライバごと落とします（Intel Iris Xe 実測: 4.75GB/ウィンドウで失敗、1.05〜2.5GBは成功）。webapp が起動するツールにも CPU 側のヒープ上限（RAMの70%）を付けています。ベイクは入力（コメントJSON・キャンバス・vpos範囲）が前回と同じなら自動で再利用します（焼き直すには `--rebake`、既存の結果を使うなら `--manifest`）。

```bash
node tools/fetch-comments.mjs --video sm9 --out ~/comments --max 20000
```

`node tools/webapp.mjs` でローカルUI（コメント取得、フレームのプレビューと画素一致の確認、実行、ダウンロード）が使えます。取得が終わるとその結果がコメントJSON欄に自動で入り（別のデータで合成してしまう事故を防ぎます）、実行履歴（完了・失敗・中止・中断）も一覧でき、出力はジョブディレクトリに残ります（中断した取得は一覧の「再開」で続きから（同じ実行のまま件数が増えていきます）。中断時点までのコメントは一覧の「使う」でそのままコメントJSONとして使えます（`.jsonl` から `.json` を復元します）。`tools/pixel-gate.mjs` は合成結果をライブラリ自身の描画と比較します（実データで差分0）。

画面が飽和した場合、ライブラリは固定コメントの位置を `Math.random()` で決めるためインスタンスごとに配置が変わります。このパイプラインは `--seed 1` で配置を固定するので、同じ入力なら同じ出力になり、焼き直しても内容が変わっていない窓は再利用できます（`--seed 0` でライブラリ本来のランダム配置、`--seed N` で別の固定配置）。

## Sample

[サンプル](https://xpadev-net.github.io/niconicomments/sample/)


### このライブラリを使用される方へ

このライブラリを使用するかどうかに関わらず、リアルタイムでコメントを取得、画面を描画、コメントの投稿という一連の流れを実装した場合、ニコニコの特許を侵害する可能性があります  
詳しくはこちら[ニコニコが保有する特許について](https://github.com/xpadev-net/niconicomments/blob/develop/ABOUT_PATENT.md)を参照してください
