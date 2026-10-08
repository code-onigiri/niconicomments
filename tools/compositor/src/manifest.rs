//! manifest.json types (bake output format, version 1).

use std::path::Path;

use anyhow::{bail, Context, Result};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    pub version: u32,
    pub canvas: Canvas,
    /// Straight (non-premultiplied) 8-bit sRGB, 0..=255.
    pub background: [f64; 4],
    /// Parsed for schema validation only; the frame lookup uses [`Manifest::frames`].
    #[allow(dead_code)]
    #[serde(rename = "vposRange")]
    pub vpos_range: VposRange,
    pub sprites: Vec<Sprite>,
    pub comments: Vec<Comment>,
    pub frames: Vec<Frame>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Canvas {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[allow(dead_code)]
pub struct VposRange {
    pub from: f64,
    pub to: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sprite {
    pub id: i32,
    pub file: String,
    /// Size the sprite is *drawn* at, in canvas space. It differs from the file's
    /// pixel size whenever the canvas is not the library's config size (the
    /// manifest is emitted in canvas space, the sprites are not).
    pub w: f64,
    pub h: f64,
    /// Pixel size of the file itself; absent in older manifests.
    #[serde(default)]
    pub file_w: Option<u32>,
    #[serde(default)]
    pub file_h: Option<u32>,
    pub pad_x: f64,
    pub pad_y: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub index: i64,
    pub owner: bool,
    /// "naka" | "ue" | "shita"
    pub loc: String,
    pub vpos: f64,
    pub t_start: f64,
    pub t_end: f64,
    /// Sprite id, or -1 for no text image.
    pub sprite: i32,
    pub x0: f64,
    pub vx: f64,
    pub w: f64,
    pub h: f64,
    pub rect_y: f64,
    pub padding_top: f64,
    pub alpha: f64,
    #[serde(default)]
    pub fill: Option<[f64; 4]>,
    #[serde(default)]
    pub waku: Option<[f64; 4]>,
    #[serde(default = "default_line_width")]
    pub line_width: f64,
}

fn default_line_width() -> f64 {
    1.0
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub from: f64,
    pub to: f64,
    pub ban: bool,
    pub rev_owner: bool,
    pub rev_viewer: bool,
}

impl Manifest {
    pub fn load(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("reading manifest {}", path.display()))?;
        let manifest: Manifest = serde_json::from_str(&text)
            .with_context(|| format!("parsing manifest {}", path.display()))?;
        if manifest.version != 1 {
            bail!("unsupported manifest version {}", manifest.version);
        }
        Ok(manifest)
    }

    /// Half-open `[from, to)` lookup; the frame list is assumed to cover the
    /// whole timeline. A vpos that falls just outside the baked range (a window
    /// boundary landing on the very last frame, or a fractional overshoot)
    /// clamps to the nearest entry: failing a multi-minute encode over the last
    /// 1e-9 of a centisecond is worse than reusing the neighbouring state.
    pub fn frame_at(&self, vpos: f64) -> Result<&Frame> {
        if let Some(frame) = self.frames.iter().find(|f| f.from <= vpos && vpos < f.to) {
            return Ok(frame);
        }
        let first = self
            .frames
            .first()
            .context("manifest has no frame states")?;
        if vpos < first.from {
            return Ok(first);
        }
        self.frames.last().context("manifest has no frame states")
    }

    pub fn sprite(&self, id: i32) -> Result<&Sprite> {
        self.sprites
            .iter()
            .find(|s| s.id == id)
            .with_context(|| format!("manifest has no sprite with id {id}"))
    }

    pub fn background_premultiplied(&self) -> [f64; 4] {
        let a = self.background[3] / 255.0;
        [
            self.background[0] / 255.0 * a,
            self.background[1] / 255.0 * a,
            self.background[2] / 255.0 * a,
            a,
        ]
    }
}
