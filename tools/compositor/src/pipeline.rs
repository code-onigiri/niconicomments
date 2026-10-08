//! Video decode / encode plumbing for the range and encode modes, plus the
//! throughput stats printed as one JSON line.

use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::Instant;

use anyhow::{bail, Context, Result};
use serde_json::json;

use crate::manifest::Manifest;
use crate::render::{Renderer, Ring};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncoderKind {
    H264Vaapi,
    LibX264,
}

impl EncoderKind {
    pub fn parse(name: &str) -> Result<Self> {
        match name {
            "h264_vaapi" => Ok(Self::H264Vaapi),
            "libx264" => Ok(Self::LibX264),
            other => bail!("unsupported --encoder {other:?} (expected h264_vaapi or libx264)"),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::H264Vaapi => "h264_vaapi",
            Self::LibX264 => "libx264",
        }
    }
}

/// Per-run throughput measurements, in microseconds.
#[derive(Default)]
pub struct Stats {
    /// `video`, `overlay` or `frames` (PNG sequence).
    pub mode: &'static str,
    /// Readbacks allowed in flight at once.
    pub inflight: usize,
    /// Is the comment layer one batched draw call per frame?
    pub batch: bool,
    pub batch_reason: String,
    /// Bind groups the frame switches between for sprite data.
    pub bind_group_count: u32,
    pub draw_calls: u64,
    pub frames: u64,
    pub per_frame_us: Vec<u64>,
    pub decode_read_us: u64,
    pub upload_us: u64,
    pub draw_us: u64,
    pub readback_us: u64,
    pub encode_write_us: u64,
    pub wall_us: u64,
}

fn ms(us: u64) -> f64 {
    (us as f64 / 1000.0 * 1000.0).round() / 1000.0
}

fn percentile(sorted: &[u64], fraction: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let rank = (fraction * sorted.len() as f64).ceil() as usize;
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

impl Stats {
    /// Print the one-line summary to stdout and return it.
    pub fn print_json(&self, adapter: &str) -> String {
        let mut sorted = self.per_frame_us.clone();
        sorted.sort_unstable();
        let sum: u64 = self.per_frame_us.iter().sum();
        let avg = if sorted.is_empty() {
            0
        } else {
            sum / sorted.len() as u64
        };
        let line = json!({
            "frames": self.frames,
            "wallMs": ms(self.wall_us),
            "fpsOverall": if self.wall_us == 0 { 0.0 } else { (self.frames as f64 * 1e6 / self.wall_us as f64 * 1000.0).round() / 1000.0 },
            "inflight": self.inflight,
            "mode": self.mode,
            "batch": self.batch,
            "batchReason": self.batch_reason,
            "bindGroupCount": self.bind_group_count,
            "drawCalls": {
                "total": self.draw_calls,
                "perFrame": if self.frames == 0 { 0.0 } else { (self.draw_calls as f64 / self.frames as f64 * 1000.0).round() / 1000.0 },
            },
            "perFrameMs": {
                "min": ms(sorted.first().copied().unwrap_or(0)),
                "avg": ms(avg),
                "p95": ms(percentile(&sorted, 0.95)),
                "max": ms(sorted.last().copied().unwrap_or(0)),
            },
            "phaseMs": {
                "decodeRead": ms(self.decode_read_us),
                "upload": ms(self.upload_us),
                "draw": ms(self.draw_us),
                "readback": ms(self.readback_us),
                "encodeWrite": ms(self.encode_write_us),
            },
            "adapter": adapter,
        });
        let line = line.to_string();
        println!("{line}");
        line
    }
}

/// One ffmpeg subprocess reading a raw RGBA frame per `read`.
pub struct Decoder {
    child: Child,
    stdout: BufReader<ChildStdout>,
}

impl Decoder {
    /// Read the video from `seek` on, for at most `duration` seconds (`-ss` /
    /// `-t` land on the input, so shards start on their own frame).
    pub fn spawn(input: &Path, seek: Option<f64>, duration: Option<f64>) -> Result<Self> {
        let mut command = Command::new("ffmpeg");
        command.args(["-v", "error"]);
        if let Some(seek) = seek {
            command.arg("-ss").arg(seek.to_string());
        }
        if let Some(duration) = duration {
            command.arg("-t").arg(duration.to_string());
        }
        let mut child = command
            .args(["-i"])
            .arg(input)
            .args(["-f", "rawvideo", "-pix_fmt", "rgba", "-"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .with_context(|| format!("spawning the decoder for {}", input.display()))?;
        let stdout = BufReader::with_capacity(
            1 << 20,
            child.stdout.take().context("decoder stdout was not piped")?,
        );
        Ok(Self { child, stdout })
    }

    /// Fill `frame` completely; `false` once the decoder is done.
    pub fn read_frame(&mut self, frame: &mut [u8]) -> Result<bool> {
        match self.stdout.read_exact(frame) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
            Err(e) => Err(e).context("reading a raw frame from the decoder"),
        }
    }

    pub fn finish(mut self) -> Result<()> {
        let status = self.child.wait().context("waiting for the decoder")?;
        if !status.success() {
            bail!("decoder ffmpeg exited with {status}");
        }
        Ok(())
    }

    /// Stop early (the range ended before the decoder did): the frames still in
    /// the pipe are unwanted, so killing is cheaper than draining them.
    pub fn abort(mut self) -> Result<()> {
        self.child.kill().context("killing the decoder")?;
        self.child.wait().context("reaping the decoder")?;
        Ok(())
    }
}

pub struct EncoderSpec {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub kind: EncoderKind,
    pub output: PathBuf,
}

pub struct Encoder {
    child: Child,
    stdin: Option<ChildStdin>,
}

impl Encoder {
    pub fn spawn(spec: &EncoderSpec) -> Result<Self> {
        let mut command = Command::new("ffmpeg");
        command.args(["-v", "error", "-y"]);
        if spec.kind == EncoderKind::H264Vaapi {
            command.args(["-vaapi_device", "/dev/dri/renderD128"]);
        }
        command
            .args(["-f", "rawvideo", "-pix_fmt", "rgba"])
            .arg("-s")
            .arg(format!("{}x{}", spec.width, spec.height))
            .args(["-r", &format_fps(spec.fps), "-i", "-"]);
        if spec.kind == EncoderKind::H264Vaapi {
            command.args(["-vf", "format=nv12,hwupload"]);
        }
        Self::push(command, spec)
    }

    /// One ffmpeg that decodes the video, overlays the raw RGBA comment layer
    /// arriving on stdin and encodes: no video frame ever reaches the CPU.
    ///
    /// The layer is premultiplied (wgpu blends `One`/`OneMinusSrcAlpha`), which
    /// has to be declared on the input *and* on the filter: the overlay only
    /// picks its premultiplied blend when the negotiated alpha mode says so.
    /// `format=rgb` keeps the blend in packed 8-bit RGB; the default yuv420
    /// would subsample chroma and round-trip through the limited range.
    pub fn spawn_overlay(
        spec: &EncoderSpec,
        input: &Path,
        seek: Option<f64>,
        duration: Option<f64>,
    ) -> Result<Self> {
        let mut command = Command::new("ffmpeg");
        command.args(["-v", "error", "-y"]);
        if spec.kind == EncoderKind::H264Vaapi {
            command.args(["-vaapi_device", "/dev/dri/renderD128"]);
        }
        if let Some(seek) = seek {
            command.arg("-ss").arg(seek.to_string());
        }
        if let Some(duration) = duration {
            command.arg("-t").arg(duration.to_string());
        }
        command.arg("-i").arg(input);
        command
            .args(["-f", "rawvideo", "-pix_fmt", "rgba"])
            .arg("-s")
            .arg(format!("{}x{}", spec.width, spec.height))
            .args(["-r", &format_fps(spec.fps)])
            .args(["-alpha_mode", "premultiplied", "-i", "-"]);
        let tail = match spec.kind {
            EncoderKind::H264Vaapi => "format=nv12,hwupload",
            EncoderKind::LibX264 => "format=yuv420p",
        };
        let graph = format!(
            "[0:v]format=rgba[bg];[bg][1:v]overlay=0:0:format=rgb:alpha=premultiplied,{tail}[out]"
        );
        command
            .arg("-filter_complex")
            .arg(graph)
            .args(["-map", "[out]"]);
        Self::push(command, spec)
    }

    /// Append the encoder settings, the output file and the stdin pipe.
    fn push(mut command: Command, spec: &EncoderSpec) -> Result<Self> {
        match spec.kind {
            EncoderKind::H264Vaapi => {
                command.args(["-c:v", "h264_vaapi", "-b:v", "10M"]);
            }
            EncoderKind::LibX264 => {
                command.args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]);
                command.args(["-pix_fmt", "yuv420p"]);
            }
        }
        command
            .arg(&spec.output)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        let mut child = command
            .spawn()
            .with_context(|| format!("spawning the {} encoder", spec.kind.as_str()))?;
        let stdin = child.stdin.take().context("encoder stdin was not piped")?;
        Ok(Self {
            child,
            stdin: Some(stdin),
        })
    }

    /// Write one RGBA frame; the write blocks on ffmpeg's backpressure.
    pub fn write_frame(&mut self, frame: &[u8]) -> Result<()> {
        self.stdin
            .as_mut()
            .context("encoder stdin is already closed")?
            .write_all(frame)
            .context("writing a raw frame to the encoder")
    }

    pub fn finish(mut self) -> Result<()> {
        drop(self.stdin.take());
        let status = self.child.wait().context("waiting for the encoder")?;
        if !status.success() {
            bail!("encoder ffmpeg exited with {status}");
        }
        Ok(())
    }
}

fn format_fps(fps: f64) -> String {
    if fps.fract() == 0.0 {
        format!("{}", fps as i64)
    } else {
        format!("{fps}")
    }
}

/// `ffprobe` the first video stream's size.
pub fn probe_size(input: &Path) -> Result<(u32, u32)> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
        ])
        .arg(input)
        .output()
        .with_context(|| format!("probing {}", input.display()))?;
    if !output.status.success() {
        bail!(
            "ffprobe failed for {}: {}",
            input.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let text = text.trim();
    let (w, h) = text
        .split_once(',')
        .with_context(|| format!("unexpected ffprobe output {text:?} (expected W,H)"))?;
    Ok((w.trim().parse()?, h.trim().parse()?))
}

/// Render `[from, to)` with `step` into `<out_dir>/frame_000000.png`.
pub fn run_sequence(
    renderer: &Renderer,
    manifest: &Manifest,
    from: f64,
    to: f64,
    step: f64,
    out_dir: &Path,
) -> Result<Stats> {
    std::fs::create_dir_all(out_dir)
        .with_context(|| format!("creating {}", out_dir.display()))?;
    let mut stats = Stats {
        mode: "frames",
        inflight: 1,
        batch: renderer.batching(),
        batch_reason: renderer.batch_reason().to_string(),
        bind_group_count: renderer.bind_group_count(),
        ..Default::default()
    };
    let wall = Instant::now();
    let mut k = 0u64;
    let mut vpos = from;
    while vpos < to {
        let frame_start = Instant::now();
        let rendered = renderer.render_timed(manifest, vpos, None)?;
        let image = image::RgbaImage::from_raw(
            manifest.canvas.width,
            manifest.canvas.height,
            rendered.rgba,
        )
        .context("renderer returned the wrong number of bytes")?;
        let path = out_dir.join(format!("frame_{k:06}.png"));
        image
            .save(&path)
            .with_context(|| format!("writing {}", path.display()))?;

        stats.upload_us += rendered.timing.upload_us;
        stats.draw_us += rendered.timing.draw_us;
        stats.draw_calls += rendered.draw_calls as u64;
        stats.readback_us += rendered.timing.readback_us;
        stats
            .per_frame_us
            .push(frame_start.elapsed().as_micros() as u64);
        stats.frames += 1;
        k += 1;
        vpos = from + k as f64 * step;
    }
    stats.wall_us = wall.elapsed().as_micros() as u64;
    Ok(stats)
}

/// Which part of the video to composite, and how many readbacks may be in
/// flight. `seek`/`duration` reach the decoder as input `-ss`/`-t`, which is
/// what lets independent processes encode shards of the same video.
pub struct Window {
    pub from: f64,
    /// Stop before the first frame whose vpos reaches this.
    pub to: Option<f64>,
    /// Exact frame count to render when the caller already knows it (shard
    /// encoders do). Preferred over deriving it from `to`, which cannot be done
    /// without rounding.
    pub frames: Option<u64>,
    pub seek: Option<f64>,
    pub duration: Option<f64>,
    pub inflight: usize,
}

fn window_stats(window: &Window, mode: &'static str, renderer: &Renderer) -> Stats {
    Stats {
        mode,
        inflight: window.inflight.max(1),
        batch: renderer.batching(),
        batch_reason: renderer.batch_reason().to_string(),
        bind_group_count: renderer.bind_group_count(),
        ..Default::default()
    }
}

fn check_canvas(manifest: &Manifest, spec: &EncoderSpec) -> Result<()> {
    if (spec.width, spec.height) != (manifest.canvas.width, manifest.canvas.height) {
        bail!(
            "encoder is set up for {}x{} but the canvas is {}x{}",
            spec.width,
            spec.height,
            manifest.canvas.width,
            manifest.canvas.height
        );
    }
    Ok(())
}

/// Retire the oldest in-flight frame and hand its pixels to the encoder.
fn drain_one(
    renderer: &Renderer,
    ring: &mut Ring,
    encoder: &mut Encoder,
    stats: &mut Stats,
) -> Result<bool> {
    let Some(rendered) = renderer.retire_frame(ring)? else {
        return Ok(false);
    };
    stats.upload_us += rendered.timing.upload_us;
    stats.draw_us += rendered.timing.draw_us;
    stats.draw_calls += rendered.draw_calls as u64;
    stats.readback_us += rendered.timing.readback_us;

    let write_start = Instant::now();
    encoder.write_frame(&rendered.rgba)?;
    stats.encode_write_us += write_start.elapsed().as_micros() as u64;
    Ok(true)
}

/// Decode `input`, composite every video frame (bottom layer), encode to
/// `spec.output`. `vpos(i) = from + i * 100 / fps`; stops at decoder EOF or
/// once `window.to` is reached.
pub fn run_encode(
    renderer: &Renderer,
    manifest: &Manifest,
    window: &Window,
    video_size: (u32, u32),
    spec: &EncoderSpec,
    input: &Path,
) -> Result<Stats> {
    check_canvas(manifest, spec)?;
    let mut decoder = Decoder::spawn(input, window.seek, window.duration)?;
    let mut encoder = Encoder::spawn(spec)?;
    let mut ring = renderer.make_ring(window.inflight, spec.width, spec.height);
    let mut video_frame = vec![0u8; (video_size.0 * video_size.1 * 4) as usize];
    let mut stats = window_stats(window, "video", renderer);
    let vpos_step = 100.0 / spec.fps;

    let wall = Instant::now();
    let mut eof = false;
    loop {
        let frame_start = Instant::now();

        let read_start = Instant::now();
        if !decoder.read_frame(&mut video_frame)? {
            eof = true;
            break;
        }
        stats.decode_read_us += read_start.elapsed().as_micros() as u64;

        let vpos = window.from + stats.frames as f64 * vpos_step;
        if window.to.is_some_and(|to| vpos >= to) {
            break;
        }
        // Free the slot the oldest frame holds *before* submitting: the wait
        // then lands on a frame the GPU finished several frames ago.
        drain_one(renderer, &mut ring, &mut encoder, &mut stats)?;
        renderer.submit_frame(&mut ring, manifest, vpos, Some(&video_frame))?;

        stats
            .per_frame_us
            .push(frame_start.elapsed().as_micros() as u64);
        stats.frames += 1;
    }
    while drain_one(renderer, &mut ring, &mut encoder, &mut stats)? {}
    stats.wall_us = wall.elapsed().as_micros() as u64;
    if eof {
        decoder.finish()?;
    } else {
        // `--to` cut the range short: the rest of the pipe is unwanted.
        decoder.abort()?;
    }
    encoder.finish()?;
    Ok(stats)
}

/// Comment-layer only encode: the same composite as [`run_encode`], but the
/// video never leaves ffmpeg. Only the transparent comment layer crosses the
/// pipe, and ffmpeg overlays it in 8-bit RGB.
pub fn run_overlay(
    renderer: &Renderer,
    manifest: &Manifest,
    window: &Window,
    spec: &EncoderSpec,
    input: &Path,
) -> Result<Stats> {
    check_canvas(manifest, spec)?;
    let frames = overlay_frames(input, window, spec.fps)?;
    let mut encoder = Encoder::spawn_overlay(spec, input, window.seek, window.duration)?;
    let mut ring = renderer.make_ring(window.inflight, spec.width, spec.height);
    let mut stats = window_stats(window, "overlay", renderer);
    let vpos_step = 100.0 / spec.fps;

    let wall = Instant::now();
    for i in 0..frames {
        let frame_start = Instant::now();
        drain_one(renderer, &mut ring, &mut encoder, &mut stats)?;
        let vpos = window.from + i as f64 * vpos_step;
        renderer.submit_frame(&mut ring, manifest, vpos, None)?;

        stats
            .per_frame_us
            .push(frame_start.elapsed().as_micros() as u64);
        stats.frames += 1;
    }
    while drain_one(renderer, &mut ring, &mut encoder, &mut stats)? {}
    stats.wall_us = wall.elapsed().as_micros() as u64;
    encoder.finish()?;
    Ok(stats)
}

/// How many comment frames `--overlay` has to feed: the layer arrives on ffmpeg
/// stdin, so it has no EOF of its own. `--to` pins it exactly; otherwise the
/// container's frame count has to do.
fn overlay_frames(input: &Path, window: &Window, fps: f64) -> Result<u64> {
    if let Some(frames) = window.frames {
        return Ok(frames);
    }
    let step = 100.0 / fps;
    if let Some(to) = window.to {
        // Counting the frames with `from + i * step < to` cannot be done with a bare
        // ceil(): 545.0000000000005 ceil()s to 546 and then asks for a vpos the
        // manifest does not cover. The tolerance keeps the intent.
        let raw = (to - window.from) / step;
        return Ok((raw + 1e-6).floor().max(0.0) as u64);
    }
    let total = probe_frames(input)?;
    let skipped = window.seek.map_or(0, |s| (s * fps).floor() as u64);
    let mut frames = total.saturating_sub(skipped);
    if let Some(duration) = window.duration {
        frames = frames.min((duration * fps).floor() as u64);
    }
    Ok(frames)
}

/// `ffprobe` the first video stream's frame count.
fn probe_frames(input: &Path) -> Result<u64> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=nb_frames",
            "-of",
            "csv=p=0",
        ])
        .arg(input)
        .output()
        .with_context(|| format!("probing {}", input.display()))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let frames = text.trim().parse().ok().filter(|f| *f > 0);
    frames.with_context(|| {
        format!(
            "{} has no frame count; pass --to to pin the overlay range",
            input.display()
        )
    })
}
