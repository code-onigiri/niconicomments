//! Offscreen wgpu compositor for one danmaku frame.
//!
//! Rendering contract (see the shared spec):
//!   - one render target, format `Rgba8Unorm` (NOT `*_Srgb`), so blending
//!     happens on sRGB-encoded 8-bit values,
//!   - premultiplied source, blend `One` / `OneMinusSrcAlpha`,
//!   - one instanced pipeline with two instance kinds: textured quad and
//!     solid-colour quad.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::mpsc;
use std::time::Instant;

use anyhow::{bail, Context, Result};
use bytemuck::{Pod, Zeroable};
use wgpu::{
    BindGroup, BindGroupLayout, Buffer, Device, Extent3d, Origin3d, Queue, StoreOp, SubmissionIndex,
    TextureAspect, TextureFormat, TexelCopyBufferInfo, TexelCopyBufferLayout, TexelCopyTextureInfo,
};

use crate::manifest::{Comment, Manifest};

/// Straight (non-premultiplied) 8-bit sRGB RGBA image, as loaded from a PNG.
pub struct SpriteImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Load every sprite listed by the manifest, relative to the manifest's directory.
pub fn load_sprites(manifest: &Manifest, dir: &Path) -> Result<Vec<SpriteImage>> {
    let mut sprites = Vec::with_capacity(manifest.sprites.len());
    for sprite in &manifest.sprites {
        let path = dir.join(&sprite.file);
        let image = image::open(&path)
            .with_context(|| format!("loading sprite {}", path.display()))?
            .to_rgba8();
        let want_w = sprite.file_w.unwrap_or(sprite.w as u32);
        let want_h = sprite.file_h.unwrap_or(sprite.h as u32);
        if image.width() != want_w || image.height() != want_h {
            bail!(
                "sprite {} is {}x{} but the manifest says {}x{}",
                sprite.file,
                image.width(),
                image.height(),
                want_w,
                want_h
            );
        }
        sprites.push(SpriteImage {
            width: image.width(),
            height: image.height(),
            rgba: image.into_raw(),
        });
    }
    Ok(sprites)
}

/// Microsecond timings for one rendered frame.
#[derive(Debug, Clone, Copy, Default)]
pub struct RenderTiming {
    /// Texture/buffer uploads (video frame + instance data).
    pub upload_us: u64,
    /// Pass recording plus `queue.submit`.
    pub draw_us: u64,
    /// Fence wait, mapping and the row copy (this is where the GPU work lands).
    pub readback_us: u64,
}

pub struct Rendered {
    pub rgba: Vec<u8>,
    pub timing: RenderTiming,
    /// Draw calls the frame issued (1 when sprite batching is on).
    pub draw_calls: u32,
}

/// One instance: either a textured quad (kind 0) or a solid quad (kind 1).
#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct Instance {
    /// x, y, w, h in pixels.
    rect: [f32; 4],
    /// u0, v0, u1, v1.
    uv: [f32; 4],
    /// Premultiplied rgba (already includes the comment alpha) for solid quads.
    color: [f32; 4],
    /// kind (0 = textured, 1 = solid), alpha, unused, unused.
    params: [f32; 4],
}

impl Instance {
    fn solid(rect: [f64; 4], color: [f64; 4], alpha: f64) -> Self {
        let a = color[3] / 255.0 * alpha;
        Self {
            rect: to_f32(rect),
            uv: [0.0, 0.0, 1.0, 1.0],
            color: [
                (color[0] / 255.0 * a) as f32,
                (color[1] / 255.0 * a) as f32,
                (color[2] / 255.0 * a) as f32,
                a as f32,
            ],
            params: [1.0, 0.0, 0.0, 0.0],
        }
    }

    fn textured(rect: [f64; 4], alpha: f64) -> Self {
        Self {
            rect: to_f32(rect),
            uv: [0.0, 0.0, 1.0, 1.0],
            color: [0.0; 4],
            params: [0.0, alpha as f32, 0.0, 0.0],
        }
    }
}

fn to_f32(v: [f64; 4]) -> [f32; 4] {
    [v[0] as f32, v[1] as f32, v[2] as f32, v[3] as f32]
}

/// Instances in mandated draw order, plus the texture slot each one draws from.
#[derive(Default)]
pub struct Built {
    pub instances: Vec<Instance>,
    /// Parallel to `instances`: texture bind-group slot, `sprites.len()` = dummy.
    pub slots: Vec<u32>,
}

impl Built {
    fn push(&mut self, slot: u32, instance: Instance) {
        self.instances.push(instance);
        self.slots.push(slot);
    }
}

/// Pure CPU half of the frame contract: active set, draw order, culling,
/// centred stroke decomposition.
pub fn build_instances(manifest: &Manifest, vpos: f64) -> Result<Built> {
    let state = manifest.frame_at(vpos)?;
    let mut built = Built::default();
    if state.ban {
        return Ok(built);
    }

    let dummy_slot = manifest.sprites.len() as u32;
    let sprite_slots: HashMap<i32, u32> = manifest
        .sprites
        .iter()
        .enumerate()
        .map(|(i, s)| (s.id, i as u32))
        .collect();
    let mut active: Vec<&Comment> = manifest
        .comments
        .iter()
        .filter(|c| c.t_start <= vpos && vpos < c.t_end)
        .collect();
    active.sort_by_key(|c| (c.owner as u8, c.index));

    let w_canvas = manifest.canvas.width as f64;
    let h_canvas = manifest.canvas.height as f64;

    for c in active {
        let reverse = if c.owner {
            state.rev_owner
        } else {
            state.rev_viewer
        };
        let mut pos_x = c.x0 - c.vx * (vpos - c.vpos);
        if reverse {
            pos_x = w_canvas - c.w - pos_x;
        }
        let pos_y = if c.loc == "shita" {
            h_canvas - c.rect_y - c.h
        } else {
            c.rect_y
        };

        if !(c.w > 0.0 && c.h > 0.0)
            || pos_x >= w_canvas
            || pos_y >= h_canvas
            || pos_x + c.w <= 0.0
            || pos_y + c.h <= 0.0
        {
            continue;
        }

        if let Some(fill) = c.fill {
            built.push(
                dummy_slot,
                Instance::solid([pos_x, pos_y, c.w, c.h], fill, c.alpha),
            );
        }

        if c.sprite >= 0 {
            let sprite = manifest.sprite(c.sprite)?;
            let slot = *sprite_slots
                .get(&c.sprite)
                .expect("sprite() found it in the same list");
            built.push(
                slot,
                Instance::textured(
                    [
                        pos_x - sprite.pad_x,
                        pos_y - c.padding_top - sprite.pad_y,
                        sprite.w as f64,
                        sprite.h as f64,
                    ],
                    c.alpha,
                ),
            );
        }

        if let Some(waku) = c.waku {
            for rect in stroke_quads(pos_x, pos_y, c.w, c.h, c.line_width) {
                built.push(dummy_slot, Instance::solid(rect, waku, c.alpha));
            }
        }
    }

    Ok(built)
}

/// `strokeRect` with the line centred on the edge, as 4 non-overlapping quads
/// (top/bottom span the corners so translucent strokes are not double-blended).
fn stroke_quads(x: f64, y: f64, w: f64, h: f64, line_width: f64) -> [[f64; 4]; 4] {
    let hw = line_width / 2.0;
    [
        [x - hw, y - hw, w + line_width, line_width],
        [x - hw, y + h - hw, w + line_width, line_width],
        [x - hw, y + hw, line_width, h - line_width],
        [x + w - hw, y + hw, line_width, h - line_width],
    ]
}

/// Shared vertex stage plus the fragment stage for whichever sprite binding the
/// adapter allows. `batched` swaps the single texture for a descriptor array
/// indexed per instance (`params.z`), which is what makes one draw call enough.
fn shader_source(batched: bool) -> String {
    let (prelude, texture, sample) = if batched {
        (
            "enable wgpu_binding_array;\n",
            "var tex: binding_array<texture_2d<f32>>;",
            "textureSampleLevel(tex[i32(in.layer)], samp, in.uv, 0.0)",
        )
    } else {
        (
            "",
            "var tex: texture_2d<f32>;",
            "textureSampleLevel(tex, samp, in.uv, 0.0)",
        )
    };
    format!(
        r#"{prelude}
struct Globals {{
    canvas: vec2<f32>,
    _pad: vec2<f32>,
}};

@group(0) @binding(0) var<uniform> globals: Globals;
@group(1) @binding(0) {texture}
@group(1) @binding(1) var samp: sampler;

struct VertexIn {{
    @location(0) corner: vec2<f32>,
}};

struct InstanceIn {{
    @location(1) rect: vec4<f32>,
    @location(2) uv: vec4<f32>,
    @location(3) color: vec4<f32>,
    @location(4) params: vec4<f32>,
}};

struct VertexOut {{
    @builtin(position) clip: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) color: vec4<f32>,
    @location(2) kind_alpha: vec2<f32>,
    @location(3) layer: f32,
}};

@vertex
fn vs_main(v: VertexIn, inst: InstanceIn) -> VertexOut {{
    let px = inst.rect.xy + v.corner * inst.rect.zw;
    let ndc = vec2<f32>(
        px.x / globals.canvas.x * 2.0 - 1.0,
        1.0 - px.y / globals.canvas.y * 2.0,
    );
    var out: VertexOut;
    out.clip = vec4<f32>(ndc, 0.0, 1.0);
    out.uv = vec2<f32>(mix(inst.uv.x, inst.uv.z, v.corner.x), mix(inst.uv.y, inst.uv.w, v.corner.y));
    out.color = inst.color;
    out.kind_alpha = vec2<f32>(inst.params.x, inst.params.y);
    out.layer = inst.params.z;
    return out;
}}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {{
    // kind 0 = textured quad, kind 1 = solid quad.
    if (in.kind_alpha.x < 0.5) {{
        // textureSampleLevel: no implicit derivatives, so allowed in non-uniform control flow.
        return {sample} * in.kind_alpha.y;
    }}
    return in.color;
}}
"#
    )
}

const INSTANCE_SIZE: u64 = std::mem::size_of::<Instance>() as u64;

/// Sprite batching: bind every sprite as one texture descriptor array so the
/// whole comment layer is a single draw call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchMode {
    /// Use the descriptor array when the adapter can do it.
    Auto,
    /// Same, but only for the report: `On` never falls back silently, it says why.
    On,
    /// Always draw sprite by sprite (the pre-batching path).
    Off,
}

impl BatchMode {
    pub fn parse(name: &str) -> Result<Self> {
        match name {
            "auto" => Ok(Self::Auto),
            "on" => Ok(Self::On),
            "off" => Ok(Self::Off),
            other => bail!("unsupported --batch {other:?} (expected auto, on or off)"),
        }
    }
}

pub struct Gpu {
    pub device: Device,
    pub queue: Queue,
    pub adapter_name: String,
    pub adapter_backend: String,
    /// `Some(max)` when the descriptor-array features were enabled.
    pub batch_max: Option<u32>,
    /// Human readable reason the batching features were or were not enabled.
    pub batch_reason: String,
}

/// The two features a per-instance texture array needs: the array itself and
/// non-uniform indexing (the index comes from instance data).
const BATCH_FEATURES: [wgpu::Features; 2] = [
    wgpu::Features::TEXTURE_BINDING_ARRAY,
    wgpu::Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING,
];
const BATCH_FEATURE_NAMES: [&str; 2] = [
    "TEXTURE_BINDING_ARRAY",
    "SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING",
];

/// Pick an adapter on the requested backends. Enumerates everything first and
/// reports it, then asks for the best non-CPU-capable adapter.
pub fn init_gpu(backends: wgpu::Backends) -> Result<Gpu> {
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends,
        flags: wgpu::InstanceFlags::default(),
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });

    for adapter in pollster::block_on(instance.enumerate_adapters(backends)) {
        let info = adapter.get_info();
        eprintln!(
            "adapter available: {} [{:?}, {:?}]",
            info.name, info.backend, info.device_type
        );
    }

    let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        compatible_surface: None,
        force_fallback_adapter: false,
        ..Default::default()
    }))
    .context("no suitable wgpu adapter")?;

    let info = adapter.get_info();
    let features = adapter.features();
    let limits = adapter.limits();

    let missing: Vec<&str> = BATCH_FEATURES
        .iter()
        .zip(BATCH_FEATURE_NAMES)
        .filter(|(feature, _)| !features.contains(**feature))
        .map(|(_, name)| name)
        .collect();
    let batch_max = missing
        .is_empty()
        .then_some(limits.max_binding_array_elements_per_shader_stage);
    let batch_reason = match batch_max {
        Some(max) => format!(
            "features TEXTURE_BINDING_ARRAY + \
             SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING enabled, \
             max_binding_array_elements_per_shader_stage {max}"
        ),
        None => format!("adapter lacks {}", missing.join(" + ")),
    };

    let mut descriptor = wgpu::DeviceDescriptor::default();
    if batch_max.is_some() {
        descriptor.required_features = BATCH_FEATURES.into_iter().fold(
            wgpu::Features::empty(),
            |enabled, feature| enabled | feature,
        );
        descriptor.required_limits.max_binding_array_elements_per_shader_stage =
            limits.max_binding_array_elements_per_shader_stage;
    }
    let (device, queue) = pollster::block_on(adapter.request_device(&descriptor))
        .context("requesting wgpu device")?;

    Ok(Gpu {
        device,
        queue,
        adapter_name: info.name,
        adapter_backend: format!("{:?}/{:?}", info.backend, info.device_type),
        batch_max,
        batch_reason,
    })
}

/// The video layer's texture, uploaded once per frame.
struct VideoTarget {
    texture: wgpu::Texture,
    bind_group: BindGroup,
    width: u32,
    height: u32,
}

pub struct Renderer {
    device: Device,
    queue: Queue,
    pipeline: wgpu::RenderPipeline,
    globals_buf: Buffer,
    globals_bg: BindGroup,
    /// One bind group per sprite (indices match `manifest.sprites`), then the dummy
    /// slot, then the video slot. Empty when batching is used.
    sprite_bgs: Vec<BindGroup>,
    /// The whole sprite set as one descriptor array (batching path).
    batch_bg: Option<BindGroup>,
    /// Why the frame is (not) drawn as a single batched draw call.
    batch_reason: String,
    /// Present only in encode mode; bind-group slot `sprites.len() + 1`.
    video: Option<VideoTarget>,
    quad_buf: Buffer,
    /// Clear to `[0, 0, 0, 0]` instead of the manifest background: the output is
    /// then a standalone premultiplied comment layer for an external compositor.
    transparent: bool,
}

impl Renderer {
    pub fn new(gpu: &Gpu, sprites: &[SpriteImage], batch: BatchMode) -> Result<Self> {
        Self::build(gpu, sprites, None, false, batch)
    }

    /// Same as [`Renderer::new`] plus a reusable bottom-layer video texture.
    pub fn with_video(
        gpu: &Gpu,
        sprites: &[SpriteImage],
        video: (u32, u32),
        batch: BatchMode,
    ) -> Result<Self> {
        Self::build(gpu, sprites, Some(video), false, batch)
    }

    /// Comment layer only: no video texture, transparent background.
    pub fn comments_only(gpu: &Gpu, sprites: &[SpriteImage], batch: BatchMode) -> Result<Self> {
        Self::build(gpu, sprites, None, true, batch)
    }

    /// Is the frame drawn as one batched draw call?
    pub fn batching(&self) -> bool {
        self.batch_bg.is_some()
    }

    pub fn batch_reason(&self) -> &str {
        &self.batch_reason
    }

    /// Bind groups the frame switches between for sprite data.
    pub fn bind_group_count(&self) -> u32 {
        if self.batching() {
            1
        } else {
            self.sprite_bgs.len() as u32
        }
    }

    fn build(
        gpu: &Gpu,
        sprites: &[SpriteImage],
        video_size: Option<(u32, u32)>,
        transparent: bool,
        batch: BatchMode,
    ) -> Result<Self> {
        let device = gpu.device.clone();
        let queue = gpu.queue.clone();

        // Slots: one per sprite, then the dummy 1x1 for solid quads, then the video.
        let slots = sprites.len() as u32 + 1 + u32::from(video_size.is_some());
        let (batching, batch_reason) = match (batch, gpu.batch_max) {
            (BatchMode::Off, _) => (false, "requested --batch off".to_string()),
            (_, None) => (false, gpu.batch_reason.clone()),
            (_, Some(max)) if max < slots => (
                false,
                format!(
                    "{slots} texture slots exceed \
                     max_binding_array_elements_per_shader_stage {max}"
                ),
            ),
            (_, Some(max)) => (
                true,
                format!("one texture array of {slots} elements (limit {max})"),
            ),
        };
        eprintln!("sprite batching: {batch_reason}");

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compositor shader"),
            source: wgpu::ShaderSource::Wgsl(shader_source(batching).into()),
        });

        let globals_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("globals layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let sampler_entry = wgpu::BindGroupLayoutEntry {
            binding: 1,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
            count: None,
        };
        let texture_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("texture layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                sampler_entry.clone(),
            ],
        });
        // Same binding, but every texture of the frame in one array.
        let array_layout = batching.then(|| {
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("sprite array layout"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            view_dimension: wgpu::TextureViewDimension::D2,
                            multisampled: false,
                        },
                        count: std::num::NonZeroU32::new(slots),
                    },
                    sampler_entry,
                ],
            })
        });
        let sprite_layout = array_layout.as_ref().unwrap_or(&texture_layout);

        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("compositor layout"),
            bind_group_layouts: &[Some(&globals_layout), Some(sprite_layout)],
            immediate_size: 0,
        });

        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("compositor pipeline"),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &[
                    Some(wgpu::VertexBufferLayout {
                        array_stride: 8,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &[wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        }],
                    }),
                    Some(wgpu::VertexBufferLayout {
                        array_stride: INSTANCE_SIZE,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &[
                            wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32x4,
                                offset: 0,
                                shader_location: 1,
                            },
                            wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32x4,
                                offset: 16,
                                shader_location: 2,
                            },
                            wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32x4,
                                offset: 32,
                                shader_location: 3,
                            },
                            wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32x4,
                                offset: 48,
                                shader_location: 4,
                            },
                        ],
                    }),
                ],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: TextureFormat::Rgba8Unorm,
                    blend: Some(wgpu::BlendState {
                        color: wgpu::BlendComponent {
                            src_factor: wgpu::BlendFactor::One,
                            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                            operation: wgpu::BlendOperation::Add,
                        },
                        alpha: wgpu::BlendComponent {
                            src_factor: wgpu::BlendFactor::One,
                            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                            operation: wgpu::BlendOperation::Add,
                        },
                    }),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });

        let globals_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("globals"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let globals_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("globals bind group"),
            layout: &globals_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: globals_buf.as_entire_binding(),
            }],
        });

        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("compositor sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });

        // Either one bind group per sprite, or every sprite as a view in the
        // frame's single descriptor array; the array keeps the textures alive.
        let mut sprite_bgs = Vec::new();
        let mut sprite_views: Vec<wgpu::TextureView> = Vec::new();
        if !batching {
            sprite_bgs.reserve(sprites.len() + 1);
        }
        for (i, sprite) in sprites.iter().enumerate() {
            // Premultiply on load; straight 8-bit in, premultiplied 8-bit texture.
            let mut pixels = sprite.rgba.clone();
            premultiply(&mut pixels);
            let texture = create_texture(
                &device,
                &queue,
                sprite.width,
                sprite.height,
                &pixels,
                &format!("sprite {i}"),
            );
            if batching {
                sprite_views.push(texture.create_view(&wgpu::TextureViewDescriptor::default()));
            } else {
                sprite_bgs.push(bind_group_for(
                    &device,
                    &texture_layout,
                    &sampler,
                    &texture,
                    &format!("sprite {i}"),
                ));
            }
        }
        // Dummy 1x1 white texture: the slot solid quads index, and the padding
        // for a descriptor array that has to be filled completely.
        let dummy = create_texture(&device, &queue, 1, 1, &[255, 255, 255, 255], "dummy");
        if batching {
            sprite_views.push(dummy.create_view(&wgpu::TextureViewDescriptor::default()));
        } else {
            sprite_bgs.push(bind_group_for(
                &device,
                &texture_layout,
                &sampler,
                &dummy,
                "dummy",
            ));
        }

        let video = match video_size {
            Some((width, height)) => {
                let texture = create_texture(&device, &queue, width, height, &[], "video");
                let bind_group =
                    bind_group_for(&device, &texture_layout, &sampler, &texture, "video");
                Some(VideoTarget {
                    texture,
                    bind_group,
                    width,
                    height,
                })
            }
            None => None,
        };

        if let Some(video) = &video {
            if batching {
                sprite_views.push(video.texture.create_view(&wgpu::TextureViewDescriptor::default()));
            } else {
                sprite_bgs.push(video.bind_group.clone());
            }
        }

        let batch_bg = array_layout.as_ref().map(|layout| {
            let views: Vec<&wgpu::TextureView> = sprite_views.iter().collect();
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("sprite array"),
                layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureViewArray(&views),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(&sampler),
                    },
                ],
            })
        });

        let quad: [[f32; 2]; 6] = [
            [0.0, 0.0],
            [1.0, 0.0],
            [0.0, 1.0],
            [0.0, 1.0],
            [1.0, 0.0],
            [1.0, 1.0],
        ];
        let quad_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("unit quad"),
            size: std::mem::size_of_val(&quad) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&quad_buf, 0, bytemuck::cast_slice(&quad));

        Ok(Self {
            device,
            queue,
            pipeline,
            globals_buf,
            globals_bg,
            sprite_bgs,
            batch_bg,
            batch_reason,
            video,
            quad_buf,
            transparent,
        })
    }

    /// Render `vpos` and return straight 8-bit sRGB RGBA, row-major, top-down.
    pub fn render(&self, manifest: &Manifest, vpos: f64) -> Result<Vec<u8>> {
        Ok(self.render_timed(manifest, vpos, None)?.rgba)
    }

    /// As [`Renderer::render`], with the per-phase timings and an optional raw
    /// RGBA video frame for the bottom layer (`self.video` must be set).
    pub fn render_timed(
        &self,
        manifest: &Manifest,
        vpos: f64,
        video_frame: Option<&[u8]>,
    ) -> Result<Rendered> {
        let mut ring = self.make_ring(1, manifest.canvas.width, manifest.canvas.height);
        self.submit_frame(&mut ring, manifest, vpos, video_frame)?;
        self.retire_frame(&mut ring)?
            .context("the frame submitted a moment ago did not retire")
    }

    /// Allocate `slots` render targets with their readback buffers. Submitting
    /// that many frames before retiring the oldest keeps them in flight, which
    /// is what hides the readback latency.
    pub fn make_ring(&self, slots: usize, width: u32, height: u32) -> Ring {
        let padded_bpr = align_up(width * 4, wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let slots = (0..slots.max(1))
            .map(|i| {
                let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some(&format!("frame {i}")),
                    size: Extent3d {
                        width,
                        height,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: TextureFormat::Rgba8Unorm,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                    view_formats: &[],
                });
                let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
                let readback = self.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some(&format!("readback {i}")),
                    size: (padded_bpr * height) as u64,
                    usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                    mapped_at_creation: false,
                });
                Slot {
                    texture,
                    view,
                    readback,
                    padded_bpr,
                    width,
                    height,
                }
            })
            .collect();
        Ring {
            slots,
            pending: VecDeque::new(),
            next: 0,
        }
    }

    /// Record, submit and `map_async` one frame into the next ring slot. Never
    /// waits for the GPU; fails if the caller let the ring fill up.
    pub fn submit_frame(
        &self,
        ring: &mut Ring,
        manifest: &Manifest,
        vpos: f64,
        video_frame: Option<&[u8]>,
    ) -> Result<()> {
        let width = manifest.canvas.width;
        let height = manifest.canvas.height;
        let built = build_instances(manifest, vpos)?;
        let slot_index = ring.take_slot()?;
        let slot = &ring.slots[slot_index];
        let view = &slot.view;

        let bg = if self.transparent {
            [0.0, 0.0, 0.0, 0.0]
        } else {
            manifest.background_premultiplied()
        };
        let clear = wgpu::Color {
            r: bg[0],
            g: bg[1],
            b: bg[2],
            a: bg[3],
        };

        // Every queue write happens before the encoder is created: queue writes
        // land in queue timeline order, so they must not interleave with pass
        // recording.
        let upload_start = Instant::now();
        self.queue.write_buffer(
            &self.globals_buf,
            0,
            bytemuck::cast_slice(&[width as f32, height as f32, 0.0, 0.0]),
        );

        let mut instances = built.instances;
        let mut slots = built.slots;
        if let (Some(video), Some(data)) = (&self.video, video_frame) {
            debug_assert_eq!(data.len(), (video.width * video.height * 4) as usize);
            self.queue.write_texture(
                TexelCopyTextureInfo {
                    texture: &video.texture,
                    mip_level: 0,
                    origin: Origin3d::ZERO,
                    aspect: TextureAspect::All,
                },
                // ffmpeg's rgba conversion of YUV video is always opaque, so no
                // premultiply here; add it if alpha video ever matters.
                data,
                TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(video.width * 4),
                    rows_per_image: Some(video.height),
                },
                Extent3d {
                    width: video.width,
                    height: video.height,
                    depth_or_array_layers: 1,
                },
            );
            // Video is the bottom layer, so it goes first. Its slot is the one
            // after the dummy (the last element of the texture array).
            instances.insert(
                0,
                Instance::textured(video_rect(width, height, video.width, video.height), 1.0),
            );
            slots.insert(0, manifest.sprites.len() as u32 + 1);
        }

        // In the batched path the texture is picked per instance, so the slot
        // index travels in `params.z`.
        if self.batching() {
            for (instance, slot) in instances.iter_mut().zip(&slots) {
                instance.params[2] = *slot as f32;
            }
        }

        let instance_buf = (!instances.is_empty()).then(|| {
            let buf = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("instances"),
                size: INSTANCE_SIZE * instances.len() as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.queue
                .write_buffer(&buf, 0, bytemuck::cast_slice(&instances));
            buf
        });
        let upload_us = upload_start.elapsed().as_micros() as u64;

        let draw_start = Instant::now();
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("frame encoder"),
            });

        let mut draw_calls = 0u32;
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("frame pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(clear),
                        store: StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });

            if let Some(instance_buf) = &instance_buf {
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &self.globals_bg, &[]);
                pass.set_vertex_buffer(0, self.quad_buf.slice(..));
                pass.set_vertex_buffer(1, instance_buf.slice(..));

                match &self.batch_bg {
                    // Every instance already knows its slot: one draw for the frame.
                    Some(batch_bg) => {
                        pass.set_bind_group(1, batch_bg, &[]);
                        pass.draw(0..6, 0..instances.len() as u32);
                        draw_calls += 1;
                    }
                    None => {
                        for (slot, first, count) in runs(&slots) {
                            pass.set_bind_group(1, &self.sprite_bgs[slot as usize], &[]);
                            pass.set_vertex_buffer(
                                1,
                                instance_buf.slice(first as u64 * INSTANCE_SIZE..),
                            );
                            pass.draw(0..6, 0..count);
                            draw_calls += 1;
                        }
                    }
                }
            }
        }

        encoder.copy_texture_to_buffer(
            TexelCopyTextureInfo {
                texture: &slot.texture,
                mip_level: 0,
                origin: Origin3d::ZERO,
                aspect: TextureAspect::All,
            },
            TexelCopyBufferInfo {
                buffer: &slot.readback,
                layout: TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(slot.padded_bpr),
                    rows_per_image: Some(height),
                },
            },
            Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        let submission = self.queue.submit(Some(encoder.finish()));
        let draw_us = draw_start.elapsed().as_micros() as u64;

        let (tx, rx) = mpsc::channel();
        slot.readback
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |result| {
                let _ = tx.send(result);
            });
        ring.pending.push_back(Pending {
            slot: slot_index,
            submission,
            rx,
            upload_us,
            draw_us,
            draw_calls,
        });
        Ok(())
    }

    /// Wait for the oldest in-flight frame, copy its rows out and unmap it.
    /// `None` once the ring has drained.
    pub fn retire_frame(&self, ring: &mut Ring) -> Result<Option<Rendered>> {
        let Some(pending) = ring.pending.pop_front() else {
            return Ok(None);
        };
        let readback_start = Instant::now();
        // Only this frame's fence is waited on: later submissions keep running
        // on the GPU while the CPU copies this one out.
        self.device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(pending.submission),
                timeout: None,
            })
            .context("waiting for readback")?;
        pending
            .rx
            .recv()
            .context("readback map callback dropped")?
            .context("mapping readback buffer")?;

        let slot = &ring.slots[pending.slot];
        let mapped = slot
            .readback
            .slice(..)
            .get_mapped_range()
            .context("reading readback buffer")?;
        let row_bytes = (slot.width * 4) as usize;
        let mut out = Vec::with_capacity(row_bytes * slot.height as usize);
        for row in 0..slot.height as usize {
            let start = row * slot.padded_bpr as usize;
            out.extend_from_slice(&mapped[start..start + row_bytes]);
        }
        drop(mapped);
        slot.readback.unmap();

        Ok(Some(Rendered {
            rgba: out,
            timing: RenderTiming {
                upload_us: pending.upload_us,
                draw_us: pending.draw_us,
                readback_us: readback_start.elapsed().as_micros() as u64,
            },
            draw_calls: pending.draw_calls,
        }))
    }
}

/// One reusable render target and the buffer its pixels are copied into.
struct Slot {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    readback: Buffer,
    padded_bpr: u32,
    width: u32,
    height: u32,
}

/// A submitted frame that has not been copied back yet.
struct Pending {
    slot: usize,
    submission: SubmissionIndex,
    rx: mpsc::Receiver<Result<(), wgpu::BufferAsyncError>>,
    upload_us: u64,
    draw_us: u64,
    draw_calls: u32,
}

/// Round-robin ring of slots plus the frames submitted into them, oldest first.
pub struct Ring {
    slots: Vec<Slot>,
    pending: VecDeque<Pending>,
    next: usize,
}

impl Ring {
    fn take_slot(&mut self) -> Result<usize> {
        if self.pending.len() >= self.slots.len() {
            bail!(
                "frame ring is full ({} slots): retire a frame before submitting another",
                self.slots.len()
            );
        }
        let slot = self.next;
        self.next = (self.next + 1) % self.slots.len();
        Ok(slot)
    }
}

/// Video placement, matching `CanvasRenderer.drawVideo`: cover the canvas,
/// centred (the longer side is cropped).
fn video_rect(canvas_w: u32, canvas_h: u32, video_w: u32, video_h: u32) -> [f64; 4] {
    let canvas_w = canvas_w as f64;
    let canvas_h = canvas_h as f64;
    let video_w = video_w as f64;
    let video_h = video_h as f64;
    let sh = canvas_h / video_h;
    let sw = canvas_w / video_w;
    let scale = if sh < sw { sw } else { sh };
    [
        (canvas_w - video_w * scale) * 0.5,
        (canvas_h - video_h * scale) * 0.5,
        video_w * scale,
        video_h * scale,
    ]
}

/// Consecutive instances sharing a texture slot collapse into one draw call.
fn runs(slots: &[u32]) -> Vec<(u32, u32, u32)> {
    let mut runs: Vec<(u32, u32, u32)> = Vec::new();
    for (i, slot) in slots.iter().enumerate() {
        match runs.last_mut() {
            Some(last) if last.0 == *slot => last.2 += 1,
            _ => runs.push((*slot, i as u32, 1)),
        }
    }
    runs
}

fn align_up(value: u32, align: u32) -> u32 {
    value.div_ceil(align) * align
}

/// Straight -> premultiplied, rounding exactly like `round(c * a / 255)`.
pub fn premultiply(rgba: &mut [u8]) {
    for px in rgba.chunks_exact_mut(4) {
        let a = px[3] as u32;
        for c in &mut px[..3] {
            *c = ((*c as u32 * a + 127) / 255) as u8;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn create_texture(
    device: &Device,
    queue: &Queue,
    width: u32,
    height: u32,
    rgba: &[u8],
    label: &str,
) -> wgpu::Texture {
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some(label),
        size: Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    if !rgba.is_empty() {
        queue.write_texture(
            TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: Origin3d::ZERO,
                aspect: TextureAspect::All,
            },
            rgba,
            TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(width * 4),
                rows_per_image: Some(height),
            },
            Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
    }
    texture
}

#[allow(clippy::too_many_arguments)]
fn bind_group_for(
    device: &Device,
    layout: &BindGroupLayout,
    sampler: &wgpu::Sampler,
    texture: &wgpu::Texture,
    label: &str,
) -> BindGroup {
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some(label),
        layout,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&view),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::Sampler(sampler),
            },
        ],
    })
}
