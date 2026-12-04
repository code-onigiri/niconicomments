# niconicomments — コメント付き動画の書き出し

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English (library documentation)](README.en.md) · [元のライブラリ](https://github.com/xpadev-net/niconicomments) · [API リファレンス](https://xpadev-net.github.io/niconicomments/) · [描画デモ](https://xpadev-net.github.io/niconicomments/sample/)

[niconicomments](https://github.com/xpadev-net/niconicomments) のフォークです。手元の動画とコメント JSON を読み込み、ニコニコ風のコメントを焼き込んだ MP4 を書き出せます。動画ファイルは自分で用意してください。このツールは動画をダウンロードしません。

## セットアップ（Linux）

- Node.js 22 以上、pnpm、Rust（Cargo）
- FFmpeg（`ffmpeg` と `ffprobe` が `PATH` にあること）
- Vulkan が使える GPU とドライバー

```bash
git clone https://github.com/code-onigiri/niconicomments.git
cd niconicomments
pnpm install --frozen-lockfile
pnpm build
pnpm exec playwright install chromium
cargo build --locked --release --manifest-path tools/compositor/Cargo.toml
```

Chromium のシステム依存ライブラリが不足している場合は、対応する Linux 環境で `pnpm exec playwright install --with-deps chromium` を実行してください。システムの Chromium を使う場合は、環境変数 `BAKE_CHROMIUM` に実行ファイルのパスを指定できます。

## ブラウザで使う

```bash
node tools/webapp.mjs
```

[http://127.0.0.1:8123/](http://127.0.0.1:8123/) を開き、手元の動画とコメント JSON を指定します。1 フレームをプレビューしてから「全体を合成」を実行すると、結果をダウンロードできます。FFmpeg が `alpha_mode` に対応していない場合は、画面の `overlay` を `off` にしてください。出力や実行履歴は `/tmp/nico-webapp` に保存されます（`--work <ディレクトリ>` で変更可）。

この画面は自分の PC で使うためのものです。インターネットには公開しないでください。

## コマンドラインで使う

リポジトリのルートで実行します。`video.mp4` と `comments.json` は手元のファイルのパスに置き換えてください。コメント JSON は下記の取得ツールの出力や、ライブラリの `formatted` 形式などが使えます。

```bash
node tools/encode-windowed.mjs \
  --input video.mp4 --data comments.json \
  --bake-dir "$(mktemp -d)" --output out.mp4
```

コメントの描画には Chromium 上で動く niconicomments を使い、合成には Rust のコンポジタ（wgpu）を使います。入力動画に音声があれば、最初の音声トラックを再エンコードせずに出力へコピーします。

### ニコニコからコメントを取得する

```bash
node tools/fetch-comments.mjs --video sm9 --recent-only --out "$HOME/nico-comments"
```

この例では `$HOME/nico-comments/sm9.json` が生成されます。過去ログを取得するには `--recent-only` を外し、ログイン済みの `user_session` を `NICONICO_SESSION` または `--session-file` で渡してください。中断した場合は同じ出力先で再実行すると続きから取得できます。セッション情報は共有したり Git に追加したりしないでください。

## 描画ライブラリとして使う

動画への焼き込みが不要なら、元のライブラリを [npm](https://www.npmjs.com/package/@xpadev-net/niconicomments) からインストールできます。

```bash
npm install @xpadev-net/niconicomments
```

```javascript
import NiconiComments from "@xpadev-net/niconicomments";
```

CDN から読み込む場合は、可変エイリアスではなく固定バージョンを指定してください。

```html
<script src="https://cdn.jsdelivr.net/npm/@xpadev-net/niconicomments@0.5.0/dist/bundle.js"></script>
```

### 動画に合わせて Canvas に描画する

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

## 長い動画を繰り返し書き出す場合

- 同じ `--bake-dir` を指定すると、入力条件が変わらない限り描画済みのデータを再利用します。強制的に描画し直すには `--rebake` を使います。
- `--sprite-cache <dir>` は描画済みのコメント画像、`--segment-cache <dir>` は内容が変わらない動画の区間を再利用します。ローカル UI ではどちらも自動で使われます。
- メモリが足りない場合は `--jobs` で並列数を、`--window` で一度に処理するフレーム数を減らしてください。

## ライセンスと利用上の注意

[MIT ライセンス](LICENSE)です。動画やコメントの利用・公開にあたっては、権利者の許諾やサービスの利用規約を確認してください。リアルタイムでのコメント取得・描画・投稿を組み合わせた機能を実装する場合は、[ニコニコが保有する特許について](ABOUT_PATENT.md)も参照してください。
