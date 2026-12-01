//! The declared observation grid and the display it belongs to (§ 6.1).
//!
//! One display, one grid, one scale. The grid never exceeds 1280×800, a smaller
//! display is never upscaled, and the scale is derived so that the same number maps
//! both axes — a 16:9 display gets a 1280×720 grid at 1.5 rather than a stretched
//! vertical scale. Physical points are the input unit: a 2× Retina panel reports
//! 1280×800 points for 2560×1600 backing pixels, and the grid then equals the
//! points at `scale = 1` (§ 6.1 rule 2).
use std::ffi::c_void;

use crate::coords::{Point, ScreenSpace};
use crate::protocol::Frame;

use super::cf::{CGDirectDisplayID, CGPoint, CGRect};

/// Declared grid width; the real one shrinks for smaller displays.
pub const GRID_WIDTH: u32 = 1280;
/// Declared grid height; the real one shrinks for smaller displays.
pub const GRID_HEIGHT: u32 = 800;
/// Upper bound on the display list we ask CoreGraphics for.
const MAX_DISPLAYS: u32 = 16;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
    fn CGDisplayPixelsWide(display: CGDirectDisplayID) -> usize;
    fn CGDisplayPixelsHigh(display: CGDirectDisplayID) -> usize;
    fn CGGetActiveDisplayList(
        max_displays: u32,
        displays: *mut CGDirectDisplayID,
        count: *mut u32,
    ) -> i32;
    fn CGMainDisplayID() -> CGDirectDisplayID;
    fn CGEventCreate(source: *mut c_void) -> *mut c_void;
    fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
}

/// One active display with its point-space bounds.
#[derive(Debug, Clone, Copy)]
pub struct Display {
    pub id: CGDirectDisplayID,
    pub bounds: CGRect,
    pub pixels_wide: usize,
    pub pixels_high: usize,
}

/// Every active display, primary first, bounded to [`MAX_DISPLAYS`].
pub fn active_displays() -> Vec<Display> {
    let mut ids = [0 as CGDirectDisplayID; MAX_DISPLAYS as usize];
    let mut count: u32 = 0;
    // SAFETY: `ids` has room for `MAX_DISPLAYS` entries and `count` is a valid
    // out-pointer; the call writes at most as many ids as the array holds.
    let status = unsafe { CGGetActiveDisplayList(MAX_DISPLAYS, ids.as_mut_ptr(), &mut count) };
    if status != 0 {
        return Vec::new();
    }
    let count = usize::try_from(count).unwrap_or(0).min(ids.len());
    ids[..count]
        .iter()
        .map(|id| Display {
            id: *id,
            // SAFETY: pure geometry lookup for a display id the system just listed.
            bounds: unsafe { CGDisplayBounds(*id) },
            // SAFETY: same.
            pixels_wide: unsafe { CGDisplayPixelsWide(*id) },
            // SAFETY: same.
            pixels_high: unsafe { CGDisplayPixelsHigh(*id) },
        })
        .collect()
}

/// Identifier of the main display, which is always present in a GUI session.
pub fn main_display_id() -> CGDirectDisplayID {
    // SAFETY: the call takes no arguments.
    unsafe { CGMainDisplayID() }
}

/// The current pointer position in display points.
pub fn cursor_location() -> Option<CGPoint> {
    // SAFETY: `CGEventCreate` takes a source or NULL and returns a +1 event, or NULL.
    let event = super::cf::Cf::owned(
        // A NULL source asks for a snapshot of the current event state.
        unsafe { CGEventCreate(std::ptr::null_mut()) }.cast_const(),
    )?;
    // SAFETY: `event` is the live event created above and the wrapper releases it.
    let point = unsafe { CGEventGetLocation(event.raw_mut()) };
    point.x.is_finite().then_some(point)
}

/// Maps a frame in display points into the declared grid (§ 6.1).
///
/// The conversion is total: a frame that lies partly outside the grid keeps its
/// negative coordinates instead of being clamped, because a window on another
/// display should look wrong in the observation rather than look like it fits.
pub(super) fn frame_to_grid(space: &ScreenSpace, frame: Frame) -> Frame {
    let usable = space.scale.is_finite()
        && space.scale > 0.0
        && space.origin.x.is_finite()
        && space.origin.y.is_finite();
    if !usable {
        return frame;
    }
    let to_grid = |value: f64, origin: f64| {
        if value.is_finite() {
            ((value - origin) / space.scale).round()
        } else {
            0.0
        }
    };
    let extent = |value: f64| {
        if value.is_finite() {
            (value / space.scale).round().max(0.0)
        } else {
            0.0
        }
    };
    Frame {
        x: to_grid(frame.x, space.origin.x),
        y: to_grid(frame.y, space.origin.y),
        width: extent(frame.width),
        height: extent(frame.height),
    }
}

/// The observation grid for a display of `width` × `height` display points (§ 6.1).
fn grid_for(width: f64, height: f64) -> (u32, u32, f64) {
    if !(width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0) {
        return (GRID_WIDTH, GRID_HEIGHT, 1.0);
    }
    let fit = (f64::from(GRID_WIDTH) / width)
        .min(f64::from(GRID_HEIGHT) / height)
        .min(1.0);
    let grid_width = (width * fit).round().clamp(1.0, f64::from(GRID_WIDTH));
    let scale = width / grid_width;
    let grid_height = (height / scale).round().clamp(1.0, f64::from(GRID_HEIGHT));
    (
        grid_width as u32,
        grid_height as u32,
        if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        },
    )
}

/// The declared space of one display.
pub(super) fn space_for(display: Display, display_count: usize) -> ScreenSpace {
    let bounds = display.bounds;
    let (grid_width, grid_height, scale) = grid_for(bounds.size.width, bounds.size.height);
    let origin = Point {
        x: bounds.origin.x,
        y: bounds.origin.y,
    };
    ScreenSpace {
        // Geometry only: the id changes when the display, its grid, its scale, its
        // origin or the display count changes, which is exactly the staleness key.
        space_id: format!(
            "mac-display-{}-{grid_width}x{grid_height}-{scale:.4}-{}x{}-{display_count}",
            display.id, origin.x, origin.y
        ),
        grid_width,
        grid_height,
        scale,
        display_count: u32::try_from(display_count).unwrap_or(0),
        captured_at: now_millis(),
        origin,
    }
}

/// The display a window is observed on: the one its centre lies on, else the one it
/// overlaps most, else the main display (§ 6.1 rule 1).
pub(super) fn pick_display(
    displays: &[Display],
    info: &super::windows::WindowInfo,
) -> Option<Display> {
    if displays.is_empty() {
        return None;
    }
    let center = info.bounds.center();
    if let Some(display) = displays
        .iter()
        .find(|display| display.bounds.contains(center))
    {
        return Some(*display);
    }
    let best = displays
        .iter()
        .max_by(|left, right| {
            overlap(left.bounds, info.bounds).total_cmp(&overlap(right.bounds, info.bounds))
        })
        .copied();
    best.filter(|display| overlap(display.bounds, info.bounds) > 0.0)
        .or_else(|| {
            let main = main_display_id();
            displays
                .iter()
                .find(|display| display.id == main)
                .or_else(|| displays.first())
                .copied()
        })
}

fn overlap(left: CGRect, right: CGRect) -> f64 {
    let width = (left.origin.x + left.size.width).min(right.origin.x + right.size.width)
        - left.origin.x.max(right.origin.x);
    let height = (left.origin.y + left.size.height).min(right.origin.y + right.size.height)
        - left.origin.y.max(right.origin.y);
    if width <= 0.0 || height <= 0.0 {
        0.0
    } else {
        width * height
    }
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::super::cf::CGSize;
    use super::*;
    use crate::coords::Point;

    fn space(scale: f64, origin: Point) -> ScreenSpace {
        ScreenSpace {
            space_id: "mac-display-1-1280x800-1.0000-0x0-1".to_string(),
            grid_width: 1280,
            grid_height: 800,
            scale,
            display_count: 1,
            captured_at: 1,
            origin,
        }
    }

    #[test]
    fn grids_match_the_documented_examples() {
        // 2560×1600 backing pixels on a 2× display are 1280×800 points: grid equals
        // points at scale 1 (§ 6.1 rule 2).
        assert_eq!(grid_for(1280.0, 800.0), (1280, 800, 1.0));
        // 16:10 laptop: 1440×900 points → the design's 1280×800 grid at 1.125.
        assert_eq!(grid_for(1440.0, 900.0), (1280, 800, 1.125));
        // 16:9: the grid keeps the aspect instead of stretching the scale.
        assert_eq!(grid_for(1920.0, 1080.0), (1280, 720, 1.5));
        // A smaller display is never upscaled.
        assert_eq!(grid_for(1024.0, 768.0), (1024, 768, 1.0));
        assert_eq!(grid_for(800.0, 600.0), (800, 600, 1.0));
        // Degenerate geometry falls back to the declared grid rather than to NaN.
        assert_eq!(grid_for(0.0, 0.0), (GRID_WIDTH, GRID_HEIGHT, 1.0));
        assert_eq!(grid_for(f64::NAN, 800.0), (GRID_WIDTH, GRID_HEIGHT, 1.0));
    }

    #[test]
    fn frames_are_mapped_with_origin_subtraction_before_scaling() {
        // The design's second-display case: negative origin, 2× scale.
        let left = space(2.0, Point { x: -1440.0, y: 0.0 });
        let frame = Frame {
            x: -1400.0,
            y: 100.0,
            width: 800.0,
            height: 600.0,
        };
        assert_eq!(
            frame_to_grid(&left, frame),
            Frame {
                x: 20.0,
                y: 50.0,
                width: 400.0,
                height: 300.0,
            }
        );
        // A frame straddling the display edge keeps its negative coordinate so the
        // model can see that part of the window is off-screen.
        let straddling = Frame {
            x: -1500.0,
            y: 0.0,
            width: 100.0,
            height: 100.0,
        };
        let mapped = frame_to_grid(&left, straddling);
        assert_eq!(mapped.x, -30.0);
        assert_eq!(mapped.width, 50.0);
        // A degenerate space is returned unchanged instead of divided by zero.
        let mut broken = space(1.0, Point::default());
        broken.scale = 0.0;
        assert_eq!(frame_to_grid(&broken, frame), frame);
    }

    #[test]
    fn the_observation_display_is_chosen_by_the_window_centre() {
        let main = Display {
            id: 1,
            bounds: CGRect {
                origin: CGPoint { x: 0.0, y: 0.0 },
                size: CGSize {
                    width: 1440.0,
                    height: 900.0,
                },
            },
            pixels_wide: 2880,
            pixels_high: 1800,
        };
        let left = Display {
            id: 2,
            bounds: CGRect {
                origin: CGPoint { x: -1920.0, y: 0.0 },
                size: CGSize {
                    width: 1920.0,
                    height: 1080.0,
                },
            },
            pixels_wide: 1920,
            pixels_high: 1080,
        };
        let displays = [main, left];
        let window = |x: f64, y: f64, width: f64, height: f64| super::super::windows::WindowInfo {
            id: 7,
            pid: 700,
            owner: "Notes".to_string(),
            title: "All Notes".to_string(),
            bounds: CGRect {
                origin: CGPoint { x, y },
                size: CGSize { width, height },
            },
            layer: 0,
        };
        // A window fully on the left display is observed on it, origin included.
        let picked =
            pick_display(&displays, &window(-1800.0, 100.0, 800.0, 600.0)).expect("display");
        assert_eq!(picked.id, 2);
        let mapped = space_for(picked, displays.len());
        assert_eq!(mapped.origin, Point { x: -1920.0, y: 0.0 });
        assert_eq!(mapped.grid_width, 1280);
        assert_eq!(mapped.scale, 1.5);
        assert!(mapped.space_id.contains("mac-display-2-"));
        assert_eq!(mapped.display_count, 2);

        // A window on the main display stays there.
        let picked = pick_display(&displays, &window(100.0, 100.0, 400.0, 300.0)).expect("display");
        assert_eq!(picked.id, 1);
        assert_eq!(space_for(picked, displays.len()).scale, 1.125);
    }

    #[test]
    fn the_space_id_tracks_geometry_only() {
        let display = Display {
            id: 6,
            bounds: CGRect {
                origin: CGPoint {
                    x: 1800.0,
                    y: 652.0,
                },
                size: CGSize {
                    width: 1920.0,
                    height: 1080.0,
                },
            },
            pixels_wide: 1920,
            pixels_high: 1080,
        };
        let first = space_for(display, 3);
        let second = space_for(display, 3);
        assert_eq!(first.space_id, second.space_id);
        assert_eq!(first.space_id, "mac-display-6-1280x720-1.5000-1800x652-3");
        assert_eq!(first.grid_width, 1280);
        assert_eq!(first.grid_height, 720);
        // Adding a display changes the id even though this display did not move.
        assert_ne!(space_for(display, 4).space_id, first.space_id);
    }
}
