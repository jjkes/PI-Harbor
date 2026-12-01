//! The macOS [`Backend`] for the computer-use controller (§ 6.1, § 6.2, § 7.2).
//!
//! Responsibilities are split by what they touch, and each module declares only the
//! Apple framework calls it wraps:
//!
//! * [`cf`] — CoreFoundation values (ownership, type checks) and the C value types;
//! * [`permissions`] — the TCC probes and the typed refusal that names the pane;
//! * [`windows`] — CoreGraphics window enumeration and window identity;
//! * [`apps`] — bundle identity through libproc/CFBundle and launch through
//!   LaunchServices;
//! * [`ax`] — the accessibility tree and the `eN` id map;
//! * [`input`] — `CGEvent` mouse and keyboard synthesis;
//! * [`capture`] — window capture to a PNG image block;
//! * [`space`] — the declared observation grid of the target display;
//! * [`actions`] — the action loop and its per-action outcomes.
//!
//! What stays here is the backend contract itself: the target window, the
//! observation assembly, and the re-observation every call ends with. Validation of
//! the action batch, the deny list, snapshot staleness and typed error codes all
//! remain the controller's job; this module re-checks the deny list and the grants
//! because a backend is also reachable on its own, and because a grant revoked
//! mid-run has to turn into `COMPUTER_PERMISSION_DENIED` rather than into events
//! that quietly do nothing.
pub mod actions;
pub mod apps;
pub mod ax;
pub mod capture;
pub mod cf;
pub mod input;
pub mod permissions;
pub mod space;
pub mod windows;

use std::collections::BTreeMap;

use crate::controller::{Backend, PerformReport, Snapshot};
use crate::coords::{self, Point, ScreenSpace};
use crate::policy;
use crate::protocol::{
    self, ActionOutcome, AppRef, Cursor, ErrorCode, ImageRef, InitParams, InitResult,
    ObserveParams, PerformParams, ProtocolError, StopParams, StopResult, Truncated, WindowRef,
};
use crate::snapshot::AxElement;

use self::ax::AxRef;
use self::permissions::{Grant, Grants};

pub use self::space::{GRID_HEIGHT, GRID_WIDTH};

/// `cu.init` platform string for this backend.
pub const PLATFORM: &str = "macos";
/// The one surface this build drives: the focused window through Accessibility.
pub const SURFACE_APP: &str = "app";

/// One observation target: the window record plus the grid it is observed in.
#[derive(Debug, Clone)]
struct Target {
    info: windows::WindowInfo,
    display: space::Display,
    space: ScreenSpace,
    focused: bool,
}

/// The macOS backend.
///
/// The struct caches exactly what the controller needs between `observe` and
/// `perform`: the identity of the observed window, the grid it was observed in, and
/// the `eN → AXUIElement` map. Everything else is re-probed per call, because TCC
/// grants, window stacking and the accessibility tree all change under a running
/// process.
pub struct MacBackend {
    grants: Grants,
    app: Option<AppRef>,
    window: Option<WindowRef>,
    space: Option<ScreenSpace>,
    /// The display the last observation declared, so `space()` re-measures the same
    /// one instead of following a window that moved to another display.
    display_id: Option<cf::CGDirectDisplayID>,
    /// Rendered elements of the last observation, for names and roles in hints.
    rendered: BTreeMap<String, AxElement>,
    /// `eN` → live accessibility element of the last observation.
    handles: BTreeMap<String, AxRef>,
    focused: Option<String>,
    source: Option<input::EventSource>,
}

impl Default for MacBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl MacBackend {
    /// A backend with no observation and no event source yet.
    pub fn new() -> Self {
        Self {
            grants: Grants::default(),
            app: None,
            window: None,
            space: None,
            display_id: None,
            rendered: BTreeMap::new(),
            handles: BTreeMap::new(),
            focused: None,
            source: None,
        }
    }

    /// The probe results from the last `init` or observation, for the host's
    /// settings page.
    pub fn grants(&self) -> Grants {
        self.grants
    }

    fn target(&self, window_id: Option<&str>) -> Result<Target, ProtocolError> {
        let info = match window_id {
            Some(text) => {
                let id = windows::parse_id(text).ok_or_else(|| {
                    ProtocolError::new(
                        ErrorCode::ElementNotFound,
                        format!("{text:?} is not a window id this backend issued"),
                    )
                    .with_hint("Use the id from the observation's window field, or omit windowId.")
                })?;
                windows::describe(id).ok_or_else(|| {
                    ProtocolError::new(
                        ErrorCode::ElementNotFound,
                        format!("window {} is no longer on screen", windows::id_string(id)),
                    )
                    .with_hint("Re-observe without windowId to follow the frontmost window.")
                })?
            }
            None => windows::frontmost().ok_or_else(|| {
                ProtocolError::new(
                    ErrorCode::ElementNotFound,
                    "no normal-layer window is on screen",
                )
                .with_hint("Ask the user to open the target window, then re-observe.")
            })?,
        };
        let focused = windows::frontmost()
            .map(|front| front.id == info.id)
            .unwrap_or(true);
        let displays = space::active_displays();
        let display = space::pick_display(&displays, &info).ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::SurfaceUnsupported,
                "the window is not on any active display",
            )
            .with_hint("Ask the user to move the window onto a display, then re-observe.")
        })?;
        Ok(Target {
            space: space::space_for(display, displays.len()),
            info,
            display,
            focused,
        })
    }

    fn capture_image(&self, target: &Target) -> Option<ImageRef> {
        capture::window_image(target.info.id)
    }
}

impl Backend for MacBackend {
    fn init(&mut self, _params: &InitParams) -> Result<InitResult, ProtocolError> {
        // A fresh init invalidates every id and releases every retained AX element.
        *self = Self::new();
        self.grants = permissions::probe();
        Ok(InitResult {
            protocol: protocol::PROTOCOL_VERSION,
            platform: PLATFORM.to_string(),
            capabilities: self.grants.capabilities(),
        })
    }

    fn space(&self) -> Option<ScreenSpace> {
        let id = self.display_id?;
        let displays = space::active_displays();
        let display = displays.iter().find(|display| display.id == id).copied()?;
        Some(space::space_for(display, displays.len()))
    }

    fn observe(&mut self, params: &ObserveParams) -> Result<Snapshot, ProtocolError> {
        let surface = params
            .surface
            .clone()
            .unwrap_or_else(|| protocol::DEFAULT_SURFACE.to_string());
        if surface != SURFACE_APP {
            return Err(unsupported_surface(&surface));
        }
        // TCC grants can be revoked while the process runs, so every observation
        // re-probes instead of trusting the `cu.init` answer.
        let grants = permissions::probe();
        self.grants = grants;
        if !grants.window_server {
            return Err(no_window_server());
        }
        if !grants.accessibility {
            return Err(permissions::denied(Grant::Accessibility));
        }

        let target = self.target(params.window_id.as_deref())?;
        let tree = ax::observe(target.info.pid, &target.space)?;

        let window = windows::window_ref(&target.info, target.focused, &target.space);
        let app = windows::app_ref(&target.info);
        let onscreen = windows::list();
        let pixels = params.want.as_ref().is_none_or(|want| want.pixels);
        let images = if pixels && grants.capture {
            self.capture_image(&target).into_iter().collect()
        } else {
            Vec::new()
        };
        let cursor = space::cursor_location()
            .and_then(|point| {
                coords::points_to_grid(
                    &target.space,
                    Point {
                        x: point.x,
                        y: point.y,
                    },
                )
                .ok()
            })
            .unwrap_or_default();

        let truncated = merged_truncated(
            tree.rendered.stats.truncated(),
            tree.nodes_truncated,
            tree.depth_truncated,
        );

        self.app = Some(app.clone());
        self.window = Some(window.clone());
        self.space = Some(target.space.clone());
        self.display_id = Some(target.display.id);
        self.rendered = tree.rendered.elements;
        self.handles = tree.handles;
        self.focused = tree.focused.clone();

        Ok(Snapshot {
            surface,
            space: target.space,
            app: Some(app),
            window: Some(window),
            focused_element_id: tree.focused,
            ax: tree.rendered.text,
            truncated,
            unchanged: None,
            images,
            apps: windows::app_infos(&onscreen),
            cursor: Cursor {
                x: cursor.x,
                y: cursor.y,
            },
        })
    }

    fn perform(&mut self, params: &PerformParams) -> Result<PerformReport, ProtocolError> {
        // The controller validates the batch before calling, and the backend
        // validates again because the backend is also reachable on its own.
        policy::validate_actions(&params.actions).map_err(ProtocolError::from)?;
        if params.actions.is_empty() {
            return Err(ProtocolError::invalid_request("no actions to perform"));
        }
        if let Some(app) = self.app.as_ref() {
            if let Some(refusal) = refusal_for_sensitive_app(app) {
                return Err(refusal);
            }
        }
        let grants = permissions::probe();
        self.grants = grants;
        if !grants.window_server {
            return Err(no_window_server());
        }

        let mut executed: Vec<ActionOutcome> = Vec::with_capacity(params.actions.len());
        let mut hint: Option<String> = None;
        for (index, action) in params.actions.iter().enumerate() {
            let step = self.apply(index, action, grants);
            if hint.is_none() {
                hint.clone_from(&step.hint);
            }
            executed.push(step.outcome);
        }
        // Every call ends with one fresh observation (§ 2.3 rule 1). Without the
        // Accessibility grant this is where the batch fails: the model gets
        // COMPUTER_PERMISSION_DENIED and the pane to open, and the outcomes above
        // are not reported as if they had worked.
        let snapshot = self.observe(&ObserveParams::default())?;
        Ok(PerformReport {
            executed,
            snapshot,
            hint,
        })
    }

    fn stop(&mut self, _params: &StopParams) -> Result<StopResult, ProtocolError> {
        // Nothing is held between calls: every chord and drag posts its own up
        // event, so there is no stuck key or button to release. Dropping the id map
        // makes a late action fail as ElementNotFound instead of acting on a tree
        // the caller has already given up on.
        self.handles.clear();
        self.rendered.clear();
        self.focused = None;
        Ok(StopResult {
            released: vec![
                "keys".to_string(),
                "buttons".to_string(),
                "drag".to_string(),
            ],
        })
    }
}

/// Merges the renderer's truncation report with the walk's own early stop.
fn merged_truncated(
    rendered: Option<Truncated>,
    nodes_truncated: bool,
    depth_truncated: bool,
) -> Option<Truncated> {
    let mut truncated = rendered.unwrap_or_default();
    truncated.nodes |= nodes_truncated;
    truncated.depth |= depth_truncated;
    if truncated.nodes || truncated.chars || truncated.depth {
        Some(truncated)
    } else {
        None
    }
}

fn unsupported_surface(surface: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::SurfaceUnsupported,
        format!("this build drives the focused window; the {surface:?} surface is not implemented"),
    )
    .with_hint("Use surface \"app\" (the default); the window capture comes with the observation.")
}

fn no_window_server() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::SurfaceUnsupported,
        "this process has no window-server session",
    )
    .with_hint(
        "Run the controller inside the user's GUI session; there is nothing to observe over ssh.",
    )
}

fn window_listing() -> String {
    const MAX_LISTED: usize = 6;
    let windows = windows::list();
    if windows.is_empty() {
        return "No normal-layer window is on screen.".to_string();
    }
    let mut listing = format!("{} on-screen windows: ", windows.len());
    for (index, window) in windows.iter().take(MAX_LISTED).enumerate() {
        if index > 0 {
            listing.push_str("; ");
        }
        listing.push_str(&format!(
            "{} {:?}",
            windows::id_string(window.id),
            windows::display_title(window)
        ));
    }
    if windows.len() > MAX_LISTED {
        listing.push_str("; …");
    }
    listing
}

/// A `cu.perform` batch the backend must refuse regardless of grants.
pub(super) fn refusal_for_sensitive_app(app: &crate::protocol::AppRef) -> Option<ProtocolError> {
    if !policy::is_sensitive_app(Some(&app.id), Some(&app.name)) {
        return None;
    }
    Some(
        ProtocolError::new(
            ErrorCode::SensitiveApp,
            format!("{} is on the sensitive-app deny list", app.name),
        )
        .with_hint(
            "Stop and ask the user to do this step themselves; password managers, terminals and \
             privacy settings are never driven by the agent.",
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncation_flags_from_both_walks_are_merged() {
        assert_eq!(merged_truncated(None, false, false), None);
        assert_eq!(
            merged_truncated(None, true, false),
            Some(Truncated {
                nodes: true,
                chars: false,
                depth: false,
            })
        );
        assert_eq!(
            merged_truncated(
                Some(Truncated {
                    nodes: false,
                    chars: true,
                    depth: false,
                }),
                false,
                true
            ),
            Some(Truncated {
                nodes: false,
                chars: true,
                depth: true,
            })
        );
        // A clean render and a clean walk stay quiet on the wire.
        assert_eq!(
            merged_truncated(
                Some(Truncated {
                    nodes: false,
                    chars: false,
                    depth: false
                }),
                false,
                false
            ),
            None
        );
    }

    #[test]
    fn unsupported_surfaces_are_named_back() {
        let error = unsupported_surface("browser");
        assert_eq!(error.code, ErrorCode::SurfaceUnsupported);
        assert!(error.message.contains("browser"));
        assert!(error.hint.contains("app"));

        let error = no_window_server();
        assert_eq!(error.code, ErrorCode::SurfaceUnsupported);
        assert!(error.message.contains("window-server"));
        assert!(error.hint.contains("GUI session"));
    }

    #[test]
    fn a_fresh_backend_reports_nothing_and_defaults_to_the_declared_grid() {
        let backend = MacBackend::new();
        assert_eq!(backend.grants(), Grants::default());
        assert!(backend.space().is_none());
        assert!(backend.app.is_none());
        assert!(backend.window.is_none());
        assert!(backend.rendered.is_empty());
        assert!(backend.handles.is_empty());
        assert_eq!((GRID_WIDTH, GRID_HEIGHT), (1280, 800));
        assert!(!MacBackend::default().grants().capture);
    }
}
