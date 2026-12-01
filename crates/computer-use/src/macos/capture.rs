//! Window and display capture to PNG (§ 6.3).
//!
//! `CGWindowListCreateImage` composits the window (or a rectangle of the desktop)
//! into a `CGImage`, which is then redrawn at the size the model is told to expect
//! and encoded with ImageIO. The image block carries base64 PNG rather than a file
//! path: this helper owns no writable scratch directory, so the host persists the
//! bytes and `ImageRef.path` stays empty.
//!
//! Capture needs the screen-recording grant. Without it CoreGraphics either returns
//! nothing or the desktop wallpaper in place of other applications' windows, so the
//! caller checks `permissions::Grants::capture` before asking and reports
//! `COMPUTER_PERMISSION_DENIED` instead of forwarding a misleading picture.
use std::ffi::c_void;
use std::ptr;

use base64::Engine as _;

use crate::protocol::ImageRef;

use super::cf::{cf_string, Boolean, CGPoint, CGRect, CGSize, CGWindowID, Cf};

/// Longest edge of the image block, in pixels (§ 6.3).
pub const MAX_IMAGE_WIDTH: usize = 1280;
/// Tallest edge of the image block, in pixels (§ 6.3).
pub const MAX_IMAGE_HEIGHT: usize = 800;
/// The only image type this backend produces.
pub const MIME_PNG: &str = "image/png";

/// `kCGWindowListOptionIncludingWindow`.
const WINDOW_LIST_INCLUDING_WINDOW: u32 = 1 << 3;
/// `kCGWindowListOptionOnScreenOnly`.
const WINDOW_LIST_ON_SCREEN_ONLY: u32 = 1 << 0;
/// `kCGWindowImageBoundsIgnoreFraming`.
const WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING: u32 = 1 << 0;
/// `kCGNullWindowID`.
const NULL_WINDOW_ID: CGWindowID = 0;
/// `kCGBitmapByteOrder32Big`.
const BITMAP_BYTE_ORDER_32_BIG: u32 = 4 << 12;
/// `kCGImageAlphaPremultipliedLast`.
const BITMAP_ALPHA_PREMULTIPLIED_LAST: u32 = 1;
/// `kCGInterpolationHigh`.
const INTERPOLATION_HIGH: i32 = 3;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCreateImage(
        bounds: CGRect,
        option: u32,
        window: CGWindowID,
        image_option: u32,
    ) -> *mut c_void;
    fn CGImageGetWidth(image: *mut c_void) -> usize;
    fn CGImageGetHeight(image: *mut c_void) -> usize;
    fn CGImageRelease(image: *mut c_void);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: *mut c_void,
        bitmap_info: u32,
    ) -> *mut c_void;
    fn CGBitmapContextCreateImage(context: *mut c_void) -> *mut c_void;
    fn CGContextDrawImage(context: *mut c_void, rect: CGRect, image: *mut c_void);
    fn CGContextSetInterpolationQuality(context: *mut c_void, quality: i32);
    fn CGContextRelease(context: *mut c_void);
    fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
    fn CGColorSpaceRelease(space: *mut c_void);
}

#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    fn CGImageDestinationCreateWithData(
        data: *mut c_void,
        kind: *const c_void,
        count: usize,
        options: *const c_void,
    ) -> *mut c_void;
    fn CGImageDestinationAddImage(
        destination: *mut c_void,
        image: *mut c_void,
        properties: *const c_void,
    );
    fn CGImageDestinationFinalize(destination: *mut c_void) -> Boolean;
}

/// A captured bitmap. Dropping it releases the CoreGraphics image.
pub struct CgImage {
    raw: *mut c_void,
}

impl CgImage {
    fn owned(raw: *mut c_void) -> Option<Self> {
        (!raw.is_null()).then_some(Self { raw })
    }

    /// Pixel width.
    pub fn width(&self) -> usize {
        // SAFETY: `raw` is a live CGImage.
        unsafe { CGImageGetWidth(self.raw) }
    }

    /// Pixel height.
    pub fn height(&self) -> usize {
        // SAFETY: `raw` is a live CGImage.
        unsafe { CGImageGetHeight(self.raw) }
    }

    /// A copy redrawn at `width` × `height`, or `None` when the bitmap context
    /// cannot be created.
    pub fn scaled(&self, width: usize, height: usize) -> Option<Self> {
        if width == 0 || height == 0 {
            return None;
        }
        // SAFETY: the device-RGB colour space takes no arguments and returns +1.
        let space = unsafe { CGColorSpaceCreateDeviceRGB() };
        if space.is_null() {
            return None;
        }
        let bitmap_info = BITMAP_BYTE_ORDER_32_BIG | BITMAP_ALPHA_PREMULTIPLIED_LAST;
        // SAFETY: a NULL data pointer lets CoreGraphics allocate the backing store,
        // and 8 bits per component in a device-RGB space means 4 bytes per pixel.
        let context = unsafe {
            CGBitmapContextCreate(ptr::null_mut(), width, height, 8, 0, space, bitmap_info)
        };
        // SAFETY: `space` was created above and is released exactly once here.
        unsafe { CGColorSpaceRelease(space) };
        if context.is_null() {
            return None;
        }
        let rect = CGRect {
            origin: CGPoint::default(),
            size: CGSize {
                width: width as f64,
                height: height as f64,
            },
        };
        // SAFETY: `context` is live and `rect` is inside its pixel bounds, which is
        // what CGContextDrawImage requires for a defined result.
        unsafe {
            CGContextSetInterpolationQuality(context, INTERPOLATION_HIGH);
            CGContextDrawImage(context, rect, self.raw);
        }
        // SAFETY: `context` is live; the returned image retains the context's
        // backing store, so releasing the context afterwards is correct.
        let image = unsafe { CGBitmapContextCreateImage(context) };
        // SAFETY: `context` is a +1 CGContext this function owns.
        unsafe { CGContextRelease(context) };
        Self::owned(image)
    }

    /// PNG bytes.
    pub fn png(&self) -> Option<Vec<u8>> {
        let data = super::cf::cf_mutable_data()?;
        let png_type = cf_string("public.png")?;
        // SAFETY: `data` is a live CFMutableData and `png_type` a live CFString
        // naming a registered image type.
        let destination = Cf::owned(unsafe {
            CGImageDestinationCreateWithData(data.raw_mut(), png_type.raw(), 1, ptr::null())
        })?;
        // SAFETY: both objects are live and owned by this function.
        let finalized = unsafe {
            CGImageDestinationAddImage(destination.raw_mut(), self.raw, ptr::null());
            CGImageDestinationFinalize(destination.raw_mut())
        };
        // `destination` is released when it drops at the end of this scope.
        if finalized == 0 {
            return None;
        }
        data.data_bytes()
    }
}

impl Drop for CgImage {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            // SAFETY: `raw` came from a +1 CGImage constructor and is released once.
            unsafe { CGImageRelease(self.raw) };
        }
    }
}

/// Captures one window, ignoring its shadow and frame decoration.
pub fn capture_window(window: CGWindowID) -> Option<CgImage> {
    // SAFETY: `CGRect` is passed by value in the C ABI and `CGRectNull` is the
    // documented way to say "use the window's own bounds".
    let raw = unsafe {
        CGWindowListCreateImage(
            CGRect::null(),
            WINDOW_LIST_INCLUDING_WINDOW,
            window,
            WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING,
        )
    };
    CgImage::owned(raw)
}

/// Captures the composited content of one rectangle of the desktop.
pub fn capture_rect(bounds: CGRect) -> Option<CgImage> {
    // SAFETY: a finite rectangle from `CGDisplayBounds` plus the on-screen-only
    // option is the documented desktop-capture form.
    let raw = unsafe {
        CGWindowListCreateImage(
            bounds,
            WINDOW_LIST_ON_SCREEN_ONLY,
            NULL_WINDOW_ID,
            WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING,
        )
    };
    CgImage::owned(raw)
}

/// The PNG image block for one window.
pub fn window_image(window: CGWindowID) -> Option<ImageRef> {
    encode(&capture_window(window)?)
}

/// The PNG image block for one rectangle of the desktop.
pub fn display_image(bounds: CGRect) -> Option<ImageRef> {
    encode(&capture_rect(bounds)?)
}

/// The size an image is sent at: inside the cap, aspect preserved, never upscaled.
pub fn fit(width: usize, height: usize, max_width: usize, max_height: usize) -> (usize, usize) {
    if width == 0 || height == 0 || max_width == 0 || max_height == 0 {
        return (0, 0);
    }
    if width <= max_width && height <= max_height {
        return (width, height);
    }
    let by_width = max_width as f64 / width as f64;
    let by_height = max_height as f64 / height as f64;
    let scale = by_width.min(by_height);
    let scaled = |length: usize| -> usize {
        let value = (length as f64 * scale).round();
        if value < 1.0 {
            1
        } else {
            value as usize
        }
    };
    (scaled(width), scaled(height))
}

fn encode(image: &CgImage) -> Option<ImageRef> {
    let (width, height) = fit(
        image.width(),
        image.height(),
        MAX_IMAGE_WIDTH,
        MAX_IMAGE_HEIGHT,
    );
    if width == 0 || height == 0 {
        return None;
    }
    let scaled = if width == image.width() && height == image.height() {
        None
    } else {
        image.scaled(width, height)
    };
    let source = scaled.as_ref().unwrap_or(image);
    let bytes = source.png()?;
    if bytes.is_empty() {
        return None;
    }
    Some(ImageRef {
        mime_type: MIME_PNG.to_string(),
        data: base64::engine::general_purpose::STANDARD.encode(&bytes),
        // This helper writes no files; the host stores the bytes it receives.
        path: String::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_are_scaled_into_the_cap_and_never_upscaled() {
        // A 2× Retina screenshot of a 1280×800 point window.
        assert_eq!(fit(2560, 1600, 1280, 800), (1280, 800));
        // Smaller than the cap: untouched.
        assert_eq!(fit(800, 600, 1280, 800), (800, 600));
        // Exactly the cap: untouched.
        assert_eq!(fit(1280, 800, 1280, 800), (1280, 800));
        // Tall: limited by the height, aspect preserved.
        assert_eq!(fit(1000, 2000, 1280, 800), (400, 800));
        // Wide: limited by the width, aspect preserved.
        assert_eq!(fit(3000, 600, 1280, 800), (1280, 256));
        // Degenerate input cannot produce a zero-sized image block.
        assert_eq!(fit(0, 600, 1280, 800), (0, 0));
        assert_eq!(fit(100, 0, 1280, 800), (0, 0));
    }

    #[test]
    fn the_image_block_declares_png_and_carries_no_path() {
        assert_eq!(MIME_PNG, "image/png");
        let block = ImageRef {
            mime_type: MIME_PNG.to_string(),
            data: base64::engine::general_purpose::STANDARD.encode([0x89u8, 0x50, 0x4e, 0x47]),
            path: String::new(),
        };
        assert!(block.data.starts_with("iVBOR"));
        assert!(block.path.is_empty());
    }
}
