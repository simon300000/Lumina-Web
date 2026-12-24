// SPDX-License-Identifier: AGPL-3.0-only
// C ABI for resvg_py.svg_to_bytes(svg_path=..., width=..., dpi=96, shape_rendering=...). Follows src/rust/lib.rs of resvg-py
// 0.5.0 (MIT, see licenses/resvg-py-MIT.txt) with its default values on macOS. It takes the file content
// and returns the RGBA pixels that Pillow reads from the PNG.
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg::{self, Options, ShapeRendering, Size, Tree, fontdb};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

static OUT_OF_MEMORY: AtomicBool = AtomicBool::new(false);

/// Records failed allocations. Rust stops the module after most of them, and the caller must be able to
/// tell them from bugs.
struct Allocator;

fn checked(pointer: *mut u8) -> *mut u8 {
    if pointer.is_null() {
        OUT_OF_MEMORY.store(true, Ordering::Relaxed);
    }
    pointer
}

unsafe impl GlobalAlloc for Allocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        checked(unsafe { System.alloc(layout) })
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        checked(unsafe { System.alloc_zeroed(layout) })
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        checked(unsafe { System.realloc(pointer, layout, size) })
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Allocator = Allocator;

/// Can also be called after the module has stopped.
#[unsafe(no_mangle)]
pub extern "C" fn rs_out_of_memory() -> bool {
    OUT_OF_MEMORY.load(Ordering::Relaxed)
}

pub struct Job {
    fonts: fontdb::Database,
    width: u32,
    height: u32,
    /// RGBA pixels, or the UTF-8 error message.
    output: Vec<u8>,
}

#[unsafe(no_mangle)]
pub extern "C" fn rs_malloc(size: usize) -> *mut u8 {
    let mut buffer: Vec<u8> = Vec::new();
    if buffer.try_reserve_exact(size.max(1)).is_err() {
        return std::ptr::null_mut();
    }
    buffer.resize(size.max(1), 0);
    Box::into_raw(buffer.into_boxed_slice()) as *mut u8
}

/// # Safety
/// `pointer` and `size` must come from `rs_malloc`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rs_free(pointer: *mut u8, size: usize) {
    unsafe { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, size.max(1)))) }
}

#[unsafe(no_mangle)]
pub extern "C" fn rs_new() -> *mut Job {
    Box::into_raw(Box::new(Job { fonts: fontdb::Database::new(), width: 0, height: 0, output: Vec::new() }))
}

/// # Safety
/// `job` must come from `rs_new`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rs_delete(job: *mut Job) {
    unsafe { drop(Box::from_raw(job)) }
}

/// Adds a font file, like `font_files`. Returns how many fonts it has.
///
/// # Safety
/// `data` must point to `size` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rs_add_font(job: &mut Job, data: *const u8, size: usize) -> usize {
    let before = job.fonts.len();
    job.fonts.load_font_data(unsafe { std::slice::from_raw_parts(data, size) }.to_vec());
    job.fonts.len() - before
}

#[unsafe(no_mangle)]
pub extern "C" fn rs_width(job: &Job) -> u32 {
    job.width
}

#[unsafe(no_mangle)]
pub extern "C" fn rs_height(job: &Job) -> u32 {
    job.height
}

#[unsafe(no_mangle)]
pub extern "C" fn rs_output(job: &Job) -> *const u8 {
    job.output.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn rs_output_size(job: &Job) -> usize {
    job.output.len()
}

/// Renders the file. 0: pixels, 1: ValueError with the message in the output. `has_text` is set to 1 if
/// resvg-py would have loaded the system fonts. `path` only appears in messages. `crisp_edges` is
/// shape_rendering="crisp_edges"; without it shapes keep the default, geometric_precision.
///
/// # Safety
/// The pointers must be valid for their sizes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rs_render(
    job: &mut Job,
    svg: *const u8,
    svg_size: usize,
    path: *const u8,
    path_size: usize,
    width: u32,
    has_text: &mut u32,
    crisp_edges: bool,
) -> u32 {
    let svg = unsafe { std::slice::from_raw_parts(svg, svg_size) };
    let path = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(path, path_size) });
    *has_text = 0;
    match render(job, svg, &path, width, has_text, crisp_edges) {
        Ok(()) => 0,
        Err(message) => {
            job.output = message.into_bytes();
            1
        }
    }
}

fn render(
    job: &mut Job,
    svg: &[u8],
    path: &str,
    width: u32,
    has_text: &mut u32,
    crisp_edges: bool,
) -> Result<(), String> {
    let unpacked;
    let mut data = svg;
    if data.starts_with(&[0x1f, 0x8b]) {
        unpacked = usvg::decompress_svgz(data).map_err(|e| format!("Failed to decompress '{path}': {e}"))?;
        data = &unpacked;
    }
    let text = std::str::from_utf8(data).map_err(|e| format!("'{path}' is not valid UTF-8: {e}"))?;
    if text.is_empty() {
        return Err("`svg_string` is empty or `svg_path` contains empty invalid svg".to_owned());
    }
    if width == 0 {
        return Err("The value of 'width' must be a positive integer".to_owned());
    }
    let text = text.trim();

    let mut options = Options {
        dpi: 96.0,
        font_family: "Times New Roman".to_owned(),
        font_size: 16.0,
        languages: vec![],
        style_sheet: Some(String::new()),
        shape_rendering: if crisp_edges { ShapeRendering::CrispEdges } else { ShapeRendering::GeometricPrecision },
        default_size: Size::from_wh(width as f32, 100.0).ok_or("Failed to build a size from 'width'")?,
        ..Options::default()
    };
    let xml = usvg::roxmltree::Document::parse_with_options(
        text,
        usvg::roxmltree::ParsingOptions { allow_dtd: true, ..Default::default() },
    )
    .map_err(|e| e.to_string())?;
    if xml.descendants().any(|n| n.has_tag_name(("http://www.w3.org/2000/svg", "text"))) {
        *has_text = 1;
        let mut fonts = std::mem::take(&mut job.fonts);
        fonts.set_serif_family("Times New Roman");
        fonts.set_sans_serif_family("Arial");
        fonts.set_cursive_family("Comic Sans MS");
        fonts.set_fantasy_family("Impact");
        fonts.set_monospace_family("Courier New");
        options.fontdb = Arc::new(fonts);
    }

    let tree = Tree::from_xmltree(&xml, &options).map_err(|e| e.to_string())?;
    let original = tree.size().to_int_size();
    let target = original.scale_to_width(width).ok_or("Failed to calculate scaled size")?;
    let mut pixmap = Pixmap::new(target.width(), target.height()).ok_or("Failed to create pixmap")?;
    let (from, to) = (original.to_size(), target.to_size());
    let transform = Transform::from_scale(to.width() / from.width(), to.height() / from.height());
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    job.width = pixmap.width();
    job.height = pixmap.height();
    // encode_png() stores the same values.
    job.output = pixmap.take_demultiplied();
    Ok(())
}
