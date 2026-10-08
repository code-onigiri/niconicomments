//! Composites danmaku frames offscreen with wgpu.
//!
//!     compositor --manifest <manifest.json> --frame <vpos> --out <frame.png>
//!     compositor --manifest <m.json> --from <vpos> --to <vpos> --step <vpos> --out-dir <dir>
//!     compositor --manifest <m.json> --from <vpos> --fps <n> --encode \
//!                --input <video> --output <out.mp4> [--encoder h264_vaapi|libx264] [--input-size WxH]
//!                [--to <vpos>] [--inflight <n>] [--overlay] [--seek <s>] [--duration <s>]
//!
//! `--frame` takes an integer or fractional vpos. The range and encode modes
//! print one JSON line of throughput stats on stdout.
//!
//! `--inflight` keeps that many readbacks in flight (default 3). `--overlay`
//! sends only the transparent comment layer to a single ffmpeg that decodes,
//! overlays and encodes. `--seek`/`--duration` and `--to` split the video into
//! independently encoded shards for `ffmpeg -f concat -c copy`. `--batch` picks
//! between one draw call per frame (a texture descriptor array, `auto`/`on`)
//! and a bind group per sprite (`off`).

mod manifest;
mod pipeline;
mod render;

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use image::RgbaImage;
use manifest::Manifest;
use pipeline::{
    probe_size, run_encode, run_overlay, run_sequence, EncoderKind, EncoderSpec, Window,
};
use render::{init_gpu, load_sprites, BatchMode, Renderer};

const USAGE: &str = "\
usage: compositor --manifest <path/to/manifest.json> --frame <vpos> --out <path.png> [--backend vulkan|gl]
       compositor --manifest <manifest.json> --from <vpos> --to <vpos> --step <vpos> --out-dir <dir>
       compositor --manifest <manifest.json> --from <vpos> --fps <n> --encode --input <video> --output <out.mp4>
                  [--encoder h264_vaapi|libx264] [--input-size WxH] [--to <vpos>] [--inflight <n>]
                  [--overlay] [--seek <seconds>] [--duration <seconds>] [--frames <n>] [--batch auto|on|off]";

struct Args {
    manifest: Option<PathBuf>,
    frame: Option<f64>,
    from: Option<f64>,
    to: Option<f64>,
    step: Option<f64>,
    out: Option<PathBuf>,
    out_dir: Option<PathBuf>,
    encode: bool,
    input: Option<PathBuf>,
    output: Option<PathBuf>,
    fps: Option<f64>,
    encoder: Option<EncoderKind>,
    input_size: Option<(u32, u32)>,
    inflight: usize,
    overlay: bool,
    batch: BatchMode,
    seek: Option<f64>,
    duration: Option<f64>,
    frames: Option<u64>,
    backend: String,
}

/// What to do, resolved from the flags before any GPU work happens.
enum Mode {
    Frame {
        frame: f64,
        out: PathBuf,
    },
    Sequence {
        from: f64,
        to: f64,
        step: f64,
        out_dir: PathBuf,
    },
    Encode {
        window: Window,
        input: PathBuf,
        output: PathBuf,
        fps: f64,
        encoder: EncoderKind,
        input_size: Option<(u32, u32)>,
        overlay: bool,
    },
}

impl Mode {
    fn resolve(args: &Args) -> Result<Self> {
        if args.overlay && !args.encode {
            bail!("--overlay only applies to --encode");
        }
        if args.encode {
            Ok(Self::Encode {
                window: Window {
                    from: args.from.context("--encode needs --from")?,
                    to: args.to,
                    seek: args.seek,
                    duration: args.duration,
                    frames: args.frames,
                    inflight: args.inflight,
                },
                input: args.input.clone().context("--encode needs --input")?,
                output: args.output.clone().context("--encode needs --output")?,
                fps: args.fps.context("--encode needs --fps")?,
                encoder: args.encoder.unwrap_or(EncoderKind::H264Vaapi),
                input_size: args.input_size,
                overlay: args.overlay,
            })
        } else if let Some(out_dir) = &args.out_dir {
            Ok(Self::Sequence {
                from: args.from.context("--out-dir needs --from")?,
                to: args.to.context("--out-dir needs --to")?,
                step: args.step.context("--out-dir needs --step")?,
                out_dir: out_dir.clone(),
            })
        } else {
            Ok(Self::Frame {
                frame: args.frame.context("--frame is required")?,
                out: args.out.clone().context("--out is required")?,
            })
        }
    }
}

/// The vaapi encoder is a lazily spawned ffmpeg child: on a box without a
/// working vaapi device its spawn fails, and that class of failure is worth
/// retrying with libx264. Anything else (a compositing or boundary error) would
/// simply happen again, and re-running a multi-minute job to fail twice wastes
/// minutes.
fn is_encoder_spawn_error(error: &anyhow::Error) -> bool {
    format!("{error:#}").contains("encoder")
}

fn main() -> Result<()> {
    let args = parse_args()?;
    let mode = Mode::resolve(&args)?;
    let backends = match args.backend.as_str() {
        "vulkan" | "vk" => wgpu::Backends::VULKAN,
        "gl" | "gles" => wgpu::Backends::GL,
        other => bail!("unsupported --backend {other:?} (expected vulkan or gl)"),
    };
    let manifest_path = args.manifest.context("--manifest is required")?;
    let manifest = Manifest::load(&manifest_path)?;
    let sprites = load_sprites(&manifest, manifest_path.parent().unwrap_or(Path::new(".")))?;

    let gpu = init_gpu(backends)?;
    eprintln!("adapter: {} ({})", gpu.adapter_name, gpu.adapter_backend);

    match mode {
        Mode::Encode {
            window,
            input,
            output,
            fps,
            encoder,
            input_size,
            overlay,
        } => {
            let spec = EncoderSpec {
                // The encoder consumes composited canvas-sized frames, which may
                // differ from the decoded video's size (cover placement).
                width: manifest.canvas.width,
                height: manifest.canvas.height,
                fps,
                kind: encoder,
                output,
            };
            let stats = if overlay {
                let renderer = Renderer::comments_only(&gpu, &sprites, args.batch)?;
                match run_overlay(&renderer, &manifest, &window, &spec, &input) {
                    Ok(stats) => stats,
                    Err(error)
                        if spec.kind == EncoderKind::H264Vaapi
                            && is_encoder_spawn_error(&error) =>
                    {
                        eprintln!("{error:#}; retrying with libx264");
                        let fallback = EncoderSpec {
                            kind: EncoderKind::LibX264,
                            ..spec
                        };
                        run_overlay(&renderer, &manifest, &window, &fallback, &input)?
                    }
                    Err(error) => return Err(error),
                }
            } else {
                let video_size = match input_size {
                    Some(size) => size,
                    None => probe_size(&input)?,
                };
                let renderer = Renderer::with_video(&gpu, &sprites, video_size, args.batch)?;
                match run_encode(&renderer, &manifest, &window, video_size, &spec, &input) {
                    Ok(stats) => stats,
                    Err(error)
                        if spec.kind == EncoderKind::H264Vaapi
                            && is_encoder_spawn_error(&error) =>
                    {
                        eprintln!("{error:#}; retrying with libx264");
                        let fallback = EncoderSpec {
                            kind: EncoderKind::LibX264,
                            ..spec
                        };
                        run_encode(&renderer, &manifest, &window, video_size, &fallback, &input)?
                    }
                    Err(error) => return Err(error),
                }
            };
            stats.print_json(&gpu.adapter_name);
        }
        Mode::Sequence {
            from,
            to,
            step,
            out_dir,
        } => {
            let renderer = Renderer::new(&gpu, &sprites, args.batch)?;
            let stats = run_sequence(&renderer, &manifest, from, to, step, &out_dir)?;
            stats.print_json(&gpu.adapter_name);
        }
        Mode::Frame { frame, out } => {
            let renderer = Renderer::new(&gpu, &sprites, args.batch)?;
            let rgba = renderer.render(&manifest, frame)?;
            if let Some(parent) = out.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)
                    .with_context(|| format!("creating {}", parent.display()))?;
            }
            let image = RgbaImage::from_raw(manifest.canvas.width, manifest.canvas.height, rgba)
                .context("renderer returned the wrong number of bytes")?;
            image
                .save(&out)
                .with_context(|| format!("writing {}", out.display()))?;
            eprintln!(
                "wrote {} ({}x{}) for vpos {frame}",
                out.display(),
                manifest.canvas.width,
                manifest.canvas.height
            );
        }
    }
    Ok(())
}

fn parse_args() -> Result<Args> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut args = Args {
        manifest: None,
        frame: None,
        from: None,
        to: None,
        step: None,
        out: None,
        out_dir: None,
        encode: false,
        input: None,
        output: None,
        fps: None,
        encoder: None,
        input_size: None,
        inflight: 3,
        overlay: false,
        batch: BatchMode::Auto,
        seek: None,
        duration: None,
        frames: None,
        backend: "vulkan".to_string(),
    };

    let mut i = 0;
    while i < argv.len() {
        let (key, inline) = match argv[i].split_once('=') {
            Some((k, v)) => (k.to_string(), Some(v.to_string())),
            None => (argv[i].clone(), None),
        };
        let mut value = || -> Result<String> {
            match &inline {
                Some(value) => Ok(value.clone()),
                None => {
                    i += 1;
                    argv.get(i)
                        .cloned()
                        .with_context(|| format!("{key} needs a value"))
                }
            }
        };
        match key.as_str() {
            "--manifest" => args.manifest = Some(PathBuf::from(value()?)),
            "--frame" => args.frame = Some(parse_vpos(&value()?, &key)?),
            "--from" => args.from = Some(parse_vpos(&value()?, &key)?),
            "--to" => args.to = Some(parse_vpos(&value()?, &key)?),
            "--step" => args.step = Some(parse_vpos(&value()?, &key)?),
            "--fps" => args.fps = Some(parse_vpos(&value()?, &key)?),
            "--out" => args.out = Some(PathBuf::from(value()?)),
            "--out-dir" => args.out_dir = Some(PathBuf::from(value()?)),
            "--encode" => args.encode = true,
            "--input" => args.input = Some(PathBuf::from(value()?)),
            "--output" => args.output = Some(PathBuf::from(value()?)),
            "--encoder" => args.encoder = Some(EncoderKind::parse(&value()?)?),
            "--input-size" => {
                let raw = value()?;
                args.input_size = Some(parse_size(&raw)?);
            }
            "--inflight" => {
                let raw = value()?;
                args.inflight = raw
                    .parse()
                    .with_context(|| format!("--inflight expects a positive count, got {raw:?}"))?;
            }
            "--overlay" => args.overlay = true,
            "--batch" => args.batch = BatchMode::parse(&value()?)?,
            "--frames" => {
                let raw = value()?;
                args.frames = Some(
                    raw.parse()
                        .with_context(|| format!("--frames expects an integer, got {raw:?}"))?,
                );
            }
            "--seek" => args.seek = Some(parse_vpos(&value()?, &key)?),
            "--duration" => args.duration = Some(parse_vpos(&value()?, &key)?),
            "--backend" => args.backend = value()?,
            "-h" | "--help" => {
                println!("{USAGE}");
                std::process::exit(0);
            }
            other => bail!("unknown argument {other:?}\n{USAGE}"),
        }
        i += 1;
    }
    Ok(args)
}

fn parse_vpos(raw: &str, key: &str) -> Result<f64> {
    raw.parse()
        .with_context(|| format!("{key} expects a number, got {raw:?}"))
}

fn parse_size(raw: &str) -> Result<(u32, u32)> {
    let (w, h) = raw
        .split_once(['x', 'X'])
        .with_context(|| format!("--input-size expects WxH, got {raw:?}"))?;
    Ok((w.trim().parse()?, h.trim().parse()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{Canvas, Comment, Frame, Sprite, VposRange};
    use crate::render::{premultiply, SpriteImage};

    const W: u32 = 48;
    const H: u32 = 24;
    const BG: [u8; 4] = [10, 20, 30, 255];
    const RED: [u8; 4] = [255, 0, 0, 255];
    const GREEN: [u8; 4] = [10, 220, 40, 255];
    const BLUE: [u8; 4] = [0, 0, 255, 255];
    const CYAN: [u8; 4] = [0, 255, 255, 255];
    const MAGENTA: [u8; 4] = [255, 0, 255, 255];

    fn comment(
        index: i64,
        owner: bool,
        loc: &str,
        x0: f64,
        vx: f64,
        w: f64,
        h: f64,
        rect_y: f64,
        sprite: i32,
    ) -> Comment {
        Comment {
            index,
            owner,
            loc: loc.to_string(),
            vpos: 0.0,
            t_start: 0.0,
            t_end: 1000.0,
            sprite,
            x0,
            vx,
            w,
            h,
            rect_y,
            padding_top: 0.0,
            alpha: 1.0,
            fill: None,
            waku: None,
            line_width: 1.0,
        }
    }

    /// Two sprites, one fill / one waku / one fractional / one integer comment,
    /// plus a reverse frame and a ban frame. Comments are listed out of order to
    /// prove the draw order is derived, not inherited.
    fn synthetic() -> Manifest {
        // index 5: fill, integer position (posX = 20 at vpos 0, 10 at vpos 10)
        let mut a = comment(5, false, "naka", 20.0, 1.0, 4.0, 4.0, 4.0, -1);
        a.fill = Some([255.0, 0.0, 0.0, 255.0]);
        // index 2: same footprint as `a`, drawn first => `a` must win
        let mut f = comment(2, false, "naka", 20.0, 1.0, 4.0, 4.0, 4.0, -1);
        f.fill = Some([0.0, 255.0, 0.0, 255.0]);
        // index 3: sprite 1 (8x3), fractional x0 => pixel 30 stays background
        let b = comment(3, false, "naka", 30.75, 0.5, 8.0, 3.0, 14.0, 1);
        // index 7: only visible once the reverse frame flips it onto the canvas
        let mut e = comment(7, false, "naka", 100.0, 1.0, 4.0, 4.0, 8.0, -1);
        e.fill = Some([0.0, 0.0, 255.0, 255.0]);
        // index 0: fill underneath the owner stroke
        let mut i = comment(0, false, "naka", 2.0, 0.0, 8.0, 8.0, 13.0, -1);
        i.fill = Some([255.0, 0.0, 255.0, 255.0]);
        // index 1: owner waku, shita, centred 2px stroke
        let mut c = comment(1, true, "shita", 6.0, 0.0, 6.0, 6.0, 4.0, -1);
        c.waku = Some([0.0, 255.0, 255.0, 255.0]);
        c.line_width = 2.0;

        Manifest {
            version: 1,
            canvas: Canvas { width: W, height: H },
            background: [10.0, 20.0, 30.0, 255.0],
            vpos_range: VposRange {
                from: 0.0,
                to: 300.0,
            },
            sprites: vec![
                Sprite {
                    id: 0,
                    file: "0.png".to_string(),
                    w: 4.0,
                    h: 4.0,
                    file_w: Some(4),
                    file_h: Some(4),
                    pad_x: 0.0,
                    pad_y: 0.0,
                },
                Sprite {
                    id: 1,
                    file: "1.png".to_string(),
                    w: 8.0,
                    h: 3.0,
                    file_w: Some(8),
                    file_h: Some(3),
                    pad_x: 0.0,
                    pad_y: 0.0,
                },
            ],
            comments: vec![c, e, i, a, f, b],
            frames: vec![
                Frame {
                    from: 0.0,
                    to: 100.0,
                    ban: false,
                    rev_owner: false,
                    rev_viewer: false,
                },
                Frame {
                    from: 100.0,
                    to: 200.0,
                    ban: false,
                    rev_owner: false,
                    rev_viewer: true,
                },
                Frame {
                    from: 200.0,
                    to: 300.0,
                    ban: true,
                    rev_owner: false,
                    rev_viewer: false,
                },
            ],
        }
    }

    fn pixel(buf: &[u8], x: u32, y: u32) -> [u8; 4] {
        let i = ((y * W + x) * 4) as usize;
        buf[i..i + 4].try_into().unwrap()
    }

    /// The two sprites `synthetic()` refers to.
    fn synthetic_sprites() -> Vec<SpriteImage> {
        vec![
            SpriteImage {
                width: 4,
                height: 4,
                rgba: [200u8, 100, 50, 255].repeat(16),
            },
            SpriteImage {
                width: 8,
                height: 3,
                rgba: [10u8, 220, 40, 255].repeat(24),
            },
        ]
    }

    #[test]
    fn renders_fixture_manifest_from_disk() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixture");
        let manifest = Manifest::load(&dir.join("manifest.json")).unwrap();
        let sprites = load_sprites(&manifest, &dir).unwrap();
        let gpu = init_gpu(wgpu::Backends::VULKAN).expect("a Vulkan adapter");
        let renderer = Renderer::new(&gpu, &sprites, BatchMode::Off).unwrap();
        let frame = renderer.render(&manifest, 0.0).unwrap();

        assert_eq!(frame.len(), (W * H * 4) as usize);
        assert_eq!(pixel(&frame, 21, 5), RED, "fill");
        assert_eq!(pixel(&frame, 24, 5), BG, "fill edge");
        assert_eq!(pixel(&frame, 31, 15), GREEN, "sprite");
        assert_eq!(pixel(&frame, 8, 14), CYAN, "owner waku");
        assert_eq!(pixel(&frame, 9, 17), MAGENTA, "fill under waku interior");
    }

    #[test]
    fn fractional_vpos_moves_the_rect_by_half_a_pixel() {
        let gpu = init_gpu(wgpu::Backends::VULKAN).expect("a Vulkan adapter");
        let renderer = Renderer::new(&gpu, &[], BatchMode::Off).unwrap();

        // x0 = 10, vx = 1 => posX = 10 - (t - vpos); at t = 0.5 the rect sits at 9.5.
        let mut c = comment(1, false, "naka", 10.0, 1.0, 4.0, 4.0, 4.0, -1);
        c.fill = Some([255.0, 0.0, 0.0, 255.0]);
        let manifest = Manifest {
            version: 1,
            canvas: Canvas { width: W, height: H },
            background: [10.0, 20.0, 30.0, 255.0],
            vpos_range: VposRange {
                from: 0.0,
                to: 100.0,
            },
            sprites: vec![],
            comments: vec![c],
            frames: vec![Frame {
                from: 0.0,
                to: 100.0,
                ban: false,
                rev_owner: false,
                rev_viewer: false,
            }],
        };

        // Integer vpos: rect [10, 14) covers pixel columns 10..13.
        let t0 = renderer.render(&manifest, 0.0).unwrap();
        assert_eq!(pixel(&t0, 9, 5), BG, "left of the rect at posX = 10.0");
        assert_eq!(pixel(&t0, 10, 5), RED);
        assert_eq!(pixel(&t0, 13, 5), RED, "right edge 14.0 still covers column 13");
        assert_eq!(pixel(&t0, 14, 5), BG);

        // Half a pixel later: rect [9.5, 13.5); the sample grid decides the edges.
        let half = renderer.render(&manifest, 0.5).unwrap();
        assert_eq!(pixel(&half, 8, 5), BG, "left of the rect at posX = 9.5");
        assert_eq!(pixel(&half, 9, 5), RED, "left edge on the sample = covered");
        assert_eq!(pixel(&half, 12, 5), RED);
        assert_eq!(pixel(&half, 13, 5), BG, "right edge on the sample = not covered");
        assert_eq!(pixel(&half, 14, 5), BG);
    }

    #[test]
    fn premultiplies_like_round_c_times_a_over_255() {
        let mut px = vec![255, 1, 128, 128];
        premultiply(&mut px);
        // (1 * 128 + 127) / 255 = 1, (128 * 128 + 127) / 255 = 64
        assert_eq!(px, vec![128, 1, 64, 128]);
    }

    #[test]
    fn renders_synthetic_frame_end_to_end() {
        let gpu = init_gpu(wgpu::Backends::VULKAN).expect("a Vulkan adapter");
        eprintln!("test adapter: {} ({})", gpu.adapter_name, gpu.adapter_backend);
        let sprites = synthetic_sprites();
        let renderer = Renderer::new(&gpu, &sprites, BatchMode::Off).unwrap();
        let manifest = synthetic();

        // vpos 0: integer positions, fractional sprite offset, owner-over-viewer order.
        let f0 = renderer.render(&manifest, 0.0).unwrap();
        assert_eq!(f0.len(), (W * H * 4) as usize);
        assert_eq!(pixel(&f0, 21, 5), RED, "index 5 fill over index 2 fill");
        assert_eq!(pixel(&f0, 24, 5), BG, "fill respects its right edge");
        assert_eq!(pixel(&f0, 3, 20), MAGENTA, "index 0 fill");
        assert_eq!(pixel(&f0, 2, 12), BG, "above the index 0 fill");
        assert_eq!(pixel(&f0, 9, 17), MAGENTA, "waku leaves the interior alone");
        assert_eq!(pixel(&f0, 10, 17), BG, "right of the index 0 fill, inside waku");
        assert_eq!(pixel(&f0, 6, 15), CYAN, "owner stroke over viewer fill");
        assert_eq!(pixel(&f0, 8, 14), CYAN, "centred top stroke");
        assert_eq!(pixel(&f0, 30, 15), BG, "fractional x0 = 30.75 leaves pixel 30 clear");
        assert_eq!(pixel(&f0, 31, 15), GREEN, "sprite starts inside pixel 31");

        // vpos 10: still integral, one 1px step per vpos.
        let f10 = renderer.render(&manifest, 10.0).unwrap();
        assert_eq!(pixel(&f10, 11, 5), RED);
        assert_eq!(pixel(&f10, 10, 5), RED, "left edge of the moved fill");
        assert_eq!(pixel(&f10, 9, 5), BG);
        assert_eq!(pixel(&f10, 26, 15), GREEN, "sprite moved to x = 25.75");
        assert_eq!(pixel(&f10, 25, 15), BG);

        // vpos 100: revViewer frame, posX = 48 - w - posX.
        let f100 = renderer.render(&manifest, 100.0).unwrap();
        assert_eq!(pixel(&f100, 45, 9), BLUE, "reversed blue fill at the right edge");
        assert_eq!(pixel(&f100, 1, 9), BG, "unreversed position is empty");
        assert_eq!(pixel(&f100, 21, 5), BG, "red fill is culled once reversed");

        // vpos 250: ban frame draws the clear colour only.
        let f250 = renderer.render(&manifest, 250.0).unwrap();
        assert_eq!(pixel(&f250, 45, 9), BG);
        assert_eq!(pixel(&f250, 21, 5), BG);
        assert_eq!(pixel(&f250, 31, 15), BG);
        assert!(f250.chunks_exact(4).all(|px| px == BG));
    }

    #[test]
    fn ring_retires_frames_in_submission_order() {
        let gpu = init_gpu(wgpu::Backends::VULKAN).expect("a Vulkan adapter");
        let sprites = synthetic_sprites();
        let renderer = Renderer::new(&gpu, &sprites, BatchMode::Off).unwrap();
        let manifest = synthetic();
        let vpos = [0.0, 10.0, 100.0, 250.0, 0.0];
        let single: Vec<Vec<u8>> = vpos
            .iter()
            .map(|v| renderer.render(&manifest, *v).unwrap())
            .collect();

        // Two slots for five frames: each submit after the second must first
        // retire one, and retirement order has to stay FIFO.
        let mut ring = renderer.make_ring(2, W, H);
        let mut pipelined = Vec::new();
        for (i, v) in vpos.iter().enumerate() {
            if i >= 2 {
                let frame = renderer.retire_frame(&mut ring).unwrap().unwrap();
                pipelined.push(frame.rgba);
            }
            renderer.submit_frame(&mut ring, &manifest, *v, None).unwrap();
        }
        while let Some(frame) = renderer.retire_frame(&mut ring).unwrap() {
            pipelined.push(frame.rgba);
        }
        assert_eq!(pipelined, single);
    }

    #[test]
    fn ring_refuses_to_overfill() {
        let gpu = init_gpu(wgpu::Backends::VULKAN).expect("a Vulkan adapter");
        let renderer = Renderer::new(&gpu, &synthetic_sprites(), BatchMode::Off).unwrap();
        let manifest = synthetic();
        let mut ring = renderer.make_ring(1, W, H);
        renderer.submit_frame(&mut ring, &manifest, 0.0, None).unwrap();
        assert!(renderer.submit_frame(&mut ring, &manifest, 1.0, None).is_err());
        assert!(renderer.retire_frame(&mut ring).unwrap().is_some());
        assert!(renderer.retire_frame(&mut ring).unwrap().is_none());
    }

    /// The descriptor-array path has to produce exactly the pixels of the
    /// one-bind-group-per-sprite path, in the same order.
    #[test]
    fn batched_render_matches_per_sprite_render() {
        let gpu = init_gpu(wgpu::Backends::VULKAN).expect("a Vulkan adapter");
        if gpu.batch_max.is_none() {
            eprintln!("skipping the batched comparison: {}", gpu.batch_reason);
            return;
        }
        let sprites = synthetic_sprites();
        let manifest = synthetic();
        let plain = Renderer::new(&gpu, &sprites, BatchMode::Off).unwrap();
        let batched = Renderer::new(&gpu, &sprites, BatchMode::On).unwrap();
        assert!(batched.batching(), "{}", batched.batch_reason());
        assert_eq!(batched.bind_group_count(), 1);
        eprintln!("batched path: {}", batched.batch_reason());

        for vpos in [0.0, 10.0, 100.0, 250.0] {
            assert_eq!(
                batched.render(&manifest, vpos).unwrap(),
                plain.render(&manifest, vpos).unwrap(),
                "batched and per-sprite output differ at vpos {vpos}"
            );
        }
    }
}
