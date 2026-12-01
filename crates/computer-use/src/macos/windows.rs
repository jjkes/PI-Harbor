//! On-screen window enumeration for the macOS backend (§ 6.1 rule 1, § 7.2).
//!
//! CoreGraphics is the cheapest trustworthy source of "which windows exist, where
//! are they, and which one is in front". The list is already ordered front-to-back
//! for `kCGWindowListOptionOnScreenOnly`, so the first normal-layer entry is the
//! window the user is looking at.
//!
//! Why the focused window record comes from
//! `CGWindowListCreateDescriptionFromArray` rather than from AX:
//!
//! * it re-reads exactly one window in the same dictionary shape as the
//!   enumeration, so there is one parser and one set of key names;
//! * it needs no Accessibility grant, so `cu.init` and the coordinate space can be
//!   reported truthfully before the user has granted anything;
//! * it is per window id instead of "whatever the app considers focused", which
//!   keeps the record pinned to the id the model was given.
//!
//! The AX element tree does come from `AXFocusedWindow` (`super::ax`), because that
//! is the only way to reach a window's accessibility subtree. The two are
//! cross-checked by owner pid, so a disagreement is detectable rather than silent.
use std::ffi::c_void;

use crate::coords::ScreenSpace;
use crate::protocol::{AppInfo, AppRef, Frame, WindowRef};

use super::apps;
use super::cf::{cf_number, CGPoint, CGRect, CGSize, CGWindowID, Cf};

/// `kCGWindowListOptionOnScreenOnly`.
const WINDOW_LIST_ON_SCREEN_ONLY: u32 = 1 << 0;
/// `kCGWindowListExcludeDesktopElements`.
const WINDOW_LIST_EXCLUDE_DESKTOP: u32 = 1 << 4;
/// `kCGNullWindowID`.
const NULL_WINDOW_ID: CGWindowID = 0;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: CGWindowID) -> *const c_void;
    fn CGWindowListCreateDescriptionFromArray(array: *const c_void) -> *const c_void;
}

/// One on-screen window, in display points.
#[derive(Debug, Clone)]
pub struct WindowInfo {
    pub id: CGWindowID,
    pub pid: i32,
    /// Application name as the window server reports it (`kCGWindowOwnerName`).
    pub owner: String,
    /// Window title, empty when the screen-recording grant is missing: macOS omits
    /// `kCGWindowName` for processes that may not read other apps' windows.
    pub title: String,
    pub bounds: CGRect,
    pub layer: i64,
}

/// Every normal-layer on-screen window, front to back.
pub fn list() -> Vec<WindowInfo> {
    onscreen_windows()
        .iter()
        .filter_map(window_from_dictionary)
        .filter(|window| window.layer == 0)
        .filter(|window| window.bounds.size.width > 0.0 && window.bounds.size.height > 0.0)
        .collect()
}

/// The frontmost normal-layer window, re-read by id so the record matches the one
/// `cu.observe` reports even if the stacking order changed a moment later.
pub fn frontmost() -> Option<WindowInfo> {
    let first = list().into_iter().next()?;
    describe(first.id).or(Some(first))
}

/// One window by id, or `None` when it is gone.
pub fn describe(window: CGWindowID) -> Option<WindowInfo> {
    let dictionary = window_description(window)?;
    let info = window_from_dictionary(&dictionary)?;
    (info.id == window).then_some(info)
}

/// The `WindowRef` shape `cu.observe` reports, with the frame mapped into the
/// declared observation grid.
pub fn window_ref(info: &WindowInfo, focused: bool, space: &ScreenSpace) -> WindowRef {
    WindowRef {
        id: id_string(info.id),
        title: display_title(info),
        frame: super::space::frame_to_grid(space, frame_from_bounds(info.bounds)),
        focused,
    }
}

/// The application that owns `info`, identified by bundle id when libproc and
/// CFBundle can resolve one and by owner name otherwise.
pub fn app_ref(info: &WindowInfo) -> AppRef {
    match apps::identity(info.pid) {
        Some((identifier, path)) => AppRef {
            id: identifier,
            name: info.owner.clone(),
            bundle_path: Some(path),
        },
        None => AppRef {
            id: info.owner.clone(),
            name: info.owner.clone(),
            bundle_path: None,
        },
    }
}

/// The applications that own an on-screen window, deduplicated by pid and bounded
/// so a busy desktop cannot flood the observation.
pub fn app_infos(windows: &[WindowInfo]) -> Vec<AppInfo> {
    const MAX_APPS: usize = 24;
    let mut seen = std::collections::BTreeSet::new();
    let mut apps = Vec::new();
    for window in windows {
        if !seen.insert(window.pid) {
            continue;
        }
        if apps.len() == MAX_APPS {
            break;
        }
        let app = app_ref(window);
        apps.push(AppInfo {
            id: app.id,
            name: app.name,
            pid: u32::try_from(window.pid).ok(),
        });
    }
    apps
}

/// Wire form of a window id: the `CGWindowID` behind a `w` prefix, so a model can
/// quote it back in `focus_window`.
pub fn id_string(id: CGWindowID) -> String {
    format!("w{id}")
}

/// Inverse of [`id_string`]; anything else is not a window id from us.
pub fn parse_id(text: &str) -> Option<CGWindowID> {
    text.strip_prefix('w')
        .filter(|digits| !digits.is_empty() && digits.chars().all(|ch| ch.is_ascii_digit()))
        .and_then(|digits| digits.parse().ok())
}

/// The title the model should see: the real one, or the owner name when macOS
/// withheld the title.
pub fn display_title(info: &WindowInfo) -> String {
    if info.title.trim().is_empty() {
        format!("{} (title unavailable)", info.owner)
    } else {
        info.title.clone()
    }
}

/// `kCGWindowBounds` to the wire `Frame`, in display points and without any
/// conversion: this is the platform record, mapped to grid space later.
pub fn frame_from_bounds(bounds: CGRect) -> Frame {
    Frame {
        x: finite(bounds.origin.x),
        y: finite(bounds.origin.y),
        width: finite(bounds.size.width),
        height: finite(bounds.size.height),
    }
}

fn finite(value: f64) -> f64 {
    if value.is_finite() {
        value
    } else {
        0.0
    }
}

fn window_from_dictionary(dictionary: &Cf) -> Option<WindowInfo> {
    let id = dictionary.dict_get("kCGWindowNumber")?.as_f64()?;
    let pid = dictionary.dict_get("kCGWindowOwnerPID")?.as_f64()?;
    let layer = dictionary
        .dict_get("kCGWindowLayer")
        .and_then(|layer| layer.as_f64())
        .unwrap_or(0.0);
    Some(WindowInfo {
        // Window ids are 32-bit, so the conversion cannot lose information a
        // window server would use.
        id: id as CGWindowID,
        pid: pid as i32,
        owner: dictionary
            .dict_get("kCGWindowOwnerName")
            .and_then(|owner| owner.as_string())
            .unwrap_or_default(),
        title: dictionary
            .dict_get("kCGWindowName")
            .and_then(|title| title.as_string())
            .unwrap_or_default(),
        bounds: bounds_from_dictionary(dictionary),
        layer: layer as i64,
    })
}

fn bounds_from_dictionary(dictionary: &Cf) -> CGRect {
    let Some(bounds) = dictionary.dict_get("kCGWindowBounds") else {
        return CGRect::default();
    };
    let number = |key: &str| bounds.dict_get(key).and_then(|value| value.as_f64());
    CGRect {
        origin: CGPoint {
            x: number("X").unwrap_or(0.0),
            y: number("Y").unwrap_or(0.0),
        },
        size: CGSize {
            width: number("Width").unwrap_or(0.0),
            height: number("Height").unwrap_or(0.0),
        },
    }
}

/// The on-screen window dictionaries, front-to-back.
fn onscreen_windows() -> Vec<Cf> {
    // SAFETY: option flags and a null relative window are both valid; the return
    // is a +1 CFArray or NULL.
    let raw = unsafe {
        CGWindowListCopyWindowInfo(
            WINDOW_LIST_ON_SCREEN_ONLY | WINDOW_LIST_EXCLUDE_DESKTOP,
            NULL_WINDOW_ID,
        )
    };
    let Some(list) = Cf::owned(raw) else {
        return Vec::new();
    };
    (0..list.array_len())
        .filter_map(|index| list.array_at(index))
        .collect()
}

/// Whether the window list can be read at all, which is what `perWindowCapture`
/// depends on. It answers even without any Accessibility or screen-recording
/// grant; only the window *titles* are withheld in that case.
pub fn window_list_is_available() -> bool {
    // SAFETY: same call as `onscreen_windows`; only the +1 result is inspected.
    let raw = unsafe {
        CGWindowListCopyWindowInfo(
            WINDOW_LIST_ON_SCREEN_ONLY | WINDOW_LIST_EXCLUDE_DESKTOP,
            NULL_WINDOW_ID,
        )
    };
    Cf::owned(raw).is_some_and(|list| list.array_len() > 0)
}

/// The window description dictionary for one window id, as returned by the same
/// `CGWindowListCopyWindowInfo` code path.
fn window_description(window: CGWindowID) -> Option<Cf> {
    let number = cf_number(window)?;
    let numbers = [number.raw()];
    let array = super::cf::cf_array(&numbers)?;
    // SAFETY: `array` is a live CFArray of one CFNumber window id.
    let raw = unsafe { CGWindowListCreateDescriptionFromArray(array.raw()) };
    let list = Cf::owned(raw)?;
    list.array_at(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::Point;

    fn space(scale: f64, origin: Point) -> ScreenSpace {
        ScreenSpace {
            space_id: "s1".to_string(),
            grid_width: 1280,
            grid_height: 800,
            scale,
            display_count: 1,
            captured_at: 1,
            origin,
        }
    }

    fn window(bounds: CGRect) -> WindowInfo {
        WindowInfo {
            id: 42,
            pid: 4242,
            owner: "Notes".to_string(),
            title: String::new(),
            bounds,
            layer: 0,
        }
    }

    #[test]
    fn window_bounds_become_the_wire_frame_unchanged() {
        let bounds = CGRect {
            origin: CGPoint { x: 100.0, y: -50.0 },
            size: CGSize {
                width: 800.0,
                height: 600.0,
            },
        };
        let frame = frame_from_bounds(bounds);
        assert_eq!(
            frame,
            Frame {
                x: 100.0,
                y: -50.0,
                width: 800.0,
                height: 600.0,
            }
        );
        // A non-finite edge is reported as zero rather than as a NaN on the wire.
        let broken = CGRect {
            origin: CGPoint {
                x: f64::NAN,
                y: 0.0,
            },
            size: CGSize {
                width: 10.0,
                height: 10.0,
            },
        };
        assert_eq!(frame_from_bounds(broken).x, 0.0);
    }

    #[test]
    fn window_frames_are_mapped_including_the_display_origin() {
        let bounds = CGRect {
            origin: CGPoint { x: 100.0, y: 50.0 },
            size: CGSize {
                width: 800.0,
                height: 600.0,
            },
        };
        // 2× points, origin at 0: every point coordinate halves.
        let reference = window_ref(&window(bounds), true, &space(2.0, Point::default()));
        assert_eq!(
            reference.frame,
            Frame {
                x: 50.0,
                y: 25.0,
                width: 400.0,
                height: 300.0,
            }
        );
        assert_eq!(reference.id, "w42");
        assert!(reference.focused);

        // A second display to the left of the primary has a negative origin, which
        // must be subtracted before the scale is applied.
        let shifted = window_ref(
            &window(bounds),
            false,
            &space(2.0, Point { x: -1440.0, y: 0.0 }),
        );
        assert_eq!(shifted.frame.x, 770.0);
        assert_eq!(shifted.frame.y, 25.0);
        assert!(!shifted.focused);
    }

    #[test]
    fn window_ids_round_trip_through_their_wire_prefix() {
        assert_eq!(id_string(42), "w42");
        assert_eq!(parse_id("w42"), Some(42));
        assert_eq!(parse_id("w0"), Some(0));
        assert_eq!(parse_id("42"), None);
        assert_eq!(parse_id("w"), None);
        assert_eq!(parse_id("w-1"), None);
        assert_eq!(parse_id("wall"), None);
    }

    #[test]
    fn a_withheld_title_falls_back_to_the_owner_name() {
        let hidden = window(CGRect::default());
        assert_eq!(display_title(&hidden), "Notes (title unavailable)");
        let mut shown = hidden;
        shown.title = "All Notes".to_string();
        assert_eq!(display_title(&shown), "All Notes");
    }
}
