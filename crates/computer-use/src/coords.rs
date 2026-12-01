//! Pure grid ↔ physical-point mapping (design § 6.1).
//!
//! The model never sees physical pixels: it sees a declared observation grid for
//! exactly one display. Every conversion here is total, pure, and rejects
//! out-of-grid input instead of clamping it, because clamping hides model
//! confusion while rejection makes the model re-observe.
use serde::{Deserialize, Serialize};

use crate::protocol::{ErrorCode, Frame, ProtocolError};

/// A pair of coordinates. The space is named by the function that produced it:
/// *grid* coordinates are what the model sees, *points* are physical display
/// points (macOS points, Windows DIPs, X11 logical pixels).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// The declared observation grid of one display (§ 6.1).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSpace {
    /// Changes whenever display geometry changes; the staleness key.
    pub space_id: String,
    pub grid_width: u32,
    pub grid_height: u32,
    /// Grid → physical points, e.g. `1.6`.
    pub scale: f64,
    pub display_count: u32,
    pub captured_at: i64,
    /// Display origin in physical points. Added after scaling on the way out and
    /// subtracted before dividing on the way back, so a display left of the
    /// primary display (negative origin) maps correctly.
    #[serde(default)]
    pub origin: Point,
}

impl ScreenSpace {
    /// Whether a grid coordinate may be addressed on this space.
    pub fn contains_grid(&self, x: f64, y: f64) -> bool {
        self.is_mappable()
            && axis_in_range(x, self.grid_width)
            && axis_in_range(y, self.grid_height)
    }

    fn is_mappable(&self) -> bool {
        self.scale.is_finite()
            && self.scale > 0.0
            && self.grid_width > 0
            && self.grid_height > 0
            && self.origin.x.is_finite()
            && self.origin.y.is_finite()
    }
}

fn axis_in_range(value: f64, limit: u32) -> bool {
    value.is_finite() && value >= 0.0 && value <= f64::from(limit)
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum Error {
    #[error("coordinate {axis}={value} lies outside the 0..={limit} grid axis")]
    OutOfRange {
        axis: &'static str,
        value: f64,
        limit: f64,
    },
    #[error("screen space {space_id:?} cannot be mapped: {reason}")]
    DegenerateSpace {
        space_id: String,
        reason: &'static str,
    },
}

impl Error {
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::OutOfRange { .. } => ErrorCode::CoordinateOutOfRange,
            // A space we cannot map is a surface we cannot observe reliably.
            Self::DegenerateSpace { .. } => ErrorCode::SurfaceUnsupported,
        }
    }

    fn degenerate(space: &ScreenSpace, reason: &'static str) -> Self {
        Self::DegenerateSpace {
            space_id: space.space_id.clone(),
            reason,
        }
    }
}

impl From<Error> for ProtocolError {
    fn from(error: Error) -> Self {
        ProtocolError::new(error.code(), error.to_string())
    }
}

fn check_space(space: &ScreenSpace) -> Result<(), Error> {
    if !(space.scale.is_finite() && space.scale > 0.0) {
        return Err(Error::degenerate(
            space,
            "scale must be a positive finite number",
        ));
    }
    if space.grid_width == 0 || space.grid_height == 0 {
        return Err(Error::degenerate(space, "grid must be non-empty"));
    }
    if !(space.origin.x.is_finite() && space.origin.y.is_finite()) {
        return Err(Error::degenerate(space, "display origin must be finite"));
    }
    Ok(())
}

fn check_axis(axis: &'static str, value: f64, limit: u32) -> Result<(), Error> {
    if axis_in_range(value, limit) {
        Ok(())
    } else {
        Err(Error::OutOfRange {
            axis,
            value,
            limit: f64::from(limit),
        })
    }
}

/// Map a model-facing grid coordinate to physical display points.
///
/// Out-of-grid coordinates are rejected, never clamped (§ 6.1 rule 4).
pub fn grid_to_points(space: &ScreenSpace, x: f64, y: f64) -> Result<Point, Error> {
    check_space(space)?;
    check_axis("x", x, space.grid_width)?;
    check_axis("y", y, space.grid_height)?;
    Ok(Point {
        x: (x * space.scale).round() + space.origin.x,
        y: (y * space.scale).round() + space.origin.y,
    })
}

/// Map physical display points back into the grid.
///
/// Used to annotate observations and to verify that a re-observed cursor still
/// lands inside the space the model believes it is acting in.
pub fn points_to_grid(space: &ScreenSpace, point: Point) -> Result<Point, Error> {
    check_space(space)?;
    let grid_x = ((point.x - space.origin.x) / space.scale).round();
    let grid_y = ((point.y - space.origin.y) / space.scale).round();
    check_axis("x", grid_x, space.grid_width)?;
    check_axis("y", grid_y, space.grid_height)?;
    Ok(Point {
        x: grid_x,
        y: grid_y,
    })
}

/// Whether `space` can no longer be trusted as the current geometry (§ 6.1
/// rule 5).
///
/// `captured_at` is deliberately excluded: it changes on every observation and
/// says nothing about geometry.
pub fn is_stale(space: &ScreenSpace, current: &ScreenSpace) -> bool {
    space.space_id != current.space_id
        || space.grid_width != current.grid_width
        || space.grid_height != current.grid_height
        || space.scale != current.scale
        || space.display_count != current.display_count
        || space.origin != current.origin
}

/// Whether a window frame drifted more than `tolerance` points, which
/// invalidates window-relative coordinates (§ 6.1 rule 6).
pub fn frame_drift_exceeds(before: &Frame, after: &Frame, tolerance: f64) -> bool {
    // A non-finite edge counts as drift: an unreadable frame is not a stable one.
    let drift = |a: f64, b: f64| {
        let delta = (a - b).abs();
        delta.is_nan() || delta > tolerance
    };
    drift(before.x, after.x)
        || drift(before.y, after.y)
        || drift(before.width, after.width)
        || drift(before.height, after.height)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn space(scale: f64, origin: Point) -> ScreenSpace {
        ScreenSpace {
            space_id: "s1".to_string(),
            grid_width: 1280,
            grid_height: 800,
            scale,
            display_count: 1,
            captured_at: 1_790_000_000_000,
            origin,
        }
    }

    #[test]
    fn grid_and_points_round_trip_at_every_scale() {
        for scale in [1.0, 1.5, 2.0] {
            let space = space(scale, Point::default());
            for x in [0.0, 1.0, 2.0, 3.0, 17.0, 640.0, 1279.0, 1280.0] {
                let points = grid_to_points(&space, x, 0.0).expect("in-range grid x");
                let back = points_to_grid(&space, points).expect("in-range points");
                assert_eq!(back.x, x, "scale {scale} x {x}");
            }
            for y in [0.0, 5.0, 44.0, 399.0, 800.0] {
                let points = grid_to_points(&space, 0.0, y).expect("in-range grid y");
                let back = points_to_grid(&space, points).expect("in-range points");
                assert_eq!(back.y, y, "scale {scale} y {y}");
            }
        }
    }

    #[test]
    fn scaling_is_applied_before_the_display_origin() {
        // A 1.6× grid at the primary display origin.
        let primary = space(1.6, Point::default());
        let points = grid_to_points(&primary, 100.0, 50.0).expect("mapped");
        assert_eq!(points, Point { x: 160.0, y: 80.0 });

        // A second display left of the primary: negative origin, offset applied.
        let left = space(2.0, Point { x: -1440.0, y: 0.0 });
        let on_left = grid_to_points(&left, 100.0, 20.0).expect("mapped");
        assert_eq!(
            on_left,
            Point {
                x: -1240.0,
                y: 40.0
            }
        );
        let back = points_to_grid(&left, on_left).expect("mapped back");
        assert_eq!(back, Point { x: 100.0, y: 20.0 });
        assert!(left.contains_grid(0.0, 0.0));
    }

    #[test]
    fn out_of_grid_coordinates_are_rejected_not_clamped() {
        let space = space(1.0, Point::default());
        let over_x = grid_to_points(&space, 1281.0, 10.0).expect_err("x above the grid");
        assert!(matches!(
            over_x,
            Error::OutOfRange {
                axis: "x",
                limit: 1280.0,
                ..
            }
        ));
        assert_eq!(over_x.code(), ErrorCode::CoordinateOutOfRange);

        let negative = grid_to_points(&space, -1.0, 0.0).expect_err("negative x");
        assert_eq!(negative.code(), ErrorCode::CoordinateOutOfRange);
        assert!(grid_to_points(&space, 0.0, 801.0).is_err());
        assert!(grid_to_points(&space, f64::NAN, 0.0).is_err());
        assert!(grid_to_points(&space, 0.0, f64::INFINITY).is_err());
        assert!(!space.contains_grid(f64::NAN, 0.0));

        // The same rejection applies on the way back from physical points.
        assert!(points_to_grid(&space, Point { x: 5000.0, y: 0.0 }).is_err());
    }

    #[test]
    fn degenerate_spaces_are_surface_failures() {
        let mut zero_scale = space(1.0, Point::default());
        zero_scale.scale = 0.0;
        let error = grid_to_points(&zero_scale, 1.0, 1.0).expect_err("zero scale");
        assert_eq!(error.code(), ErrorCode::SurfaceUnsupported);
        assert!(error.to_string().contains("scale"));

        let mut empty = space(1.0, Point::default());
        empty.grid_width = 0;
        assert!(grid_to_points(&empty, 0.0, 0.0).is_err());

        let mut bad_origin = space(1.0, Point::default());
        bad_origin.origin.x = f64::NAN;
        assert!(grid_to_points(&bad_origin, 0.0, 0.0).is_err());
    }

    #[test]
    fn staleness_tracks_geometry_but_not_capture_time() {
        let observed = space(1.0, Point::default());
        let mut current = observed.clone();
        current.captured_at += 5_000;
        assert!(!is_stale(&observed, &current));

        let mut moved = observed.clone();
        moved.space_id = "s2".to_string();
        assert!(is_stale(&observed, &moved));

        let mut rescaled = observed.clone();
        rescaled.scale = 1.5;
        assert!(is_stale(&observed, &rescaled));

        let mut reorigined = observed.clone();
        reorigined.origin = Point { x: -1920.0, y: 0.0 };
        assert!(is_stale(&observed, &reorigined));

        let mut unplugged = observed.clone();
        unplugged.display_count = 0;
        assert!(is_stale(&observed, &unplugged));

        let mut resized = observed.clone();
        resized.grid_width = 1024;
        assert!(is_stale(&observed, &resized));
    }

    #[test]
    fn window_frame_drift_is_measured_against_a_tolerance() {
        let before = Frame {
            x: 100.0,
            y: 200.0,
            width: 800.0,
            height: 600.0,
        };
        let nudged = Frame { x: 104.0, ..before };
        assert!(!frame_drift_exceeds(&before, &nudged, 4.0));
        assert!(frame_drift_exceeds(&before, &nudged, 1.0));
        let resized = Frame {
            height: 601.0,
            ..before
        };
        assert!(frame_drift_exceeds(&before, &resized, 0.5));
        assert!(!frame_drift_exceeds(&before, &before, 0.0));
    }
}
