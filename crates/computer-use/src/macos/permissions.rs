//! OS grant probes and the typed refusal that names the pane to fix (§ 9.2).
//!
//! macOS hands these permissions out through TCC, and TCC can be revoked while the
//! process runs, so nothing here is cached across calls: `cu.init` reports the
//! state once, and every observation re-probes so a revoked grant turns into
//! `COMPUTER_PERMISSION_DENIED` instead of a stream of events that silently do
//! nothing.
//!
//! The grant is attributed to the *responsible* process, not always to this
//! helper: launched from a terminal, TCC usually lists the terminal app; spawned by
//! PI-Desktop, it lists the app bundle. The hint therefore names this binary and
//! the app that launched it, because the user has to find the right row.
use std::ffi::c_void;

use crate::protocol::{Capabilities, ErrorCode, ProtocolError};

use super::cf::{Boolean, Cf};

/// The System Settings pane that holds the Accessibility grant.
pub const ACCESSIBILITY_PANE: &str = "Privacy & Security → Accessibility";
/// The System Settings pane that holds the screen-capture grant.
pub const SCREEN_CAPTURE_PANE: &str = "Privacy & Security → Screen Capture";

/// Fallback name for this helper when the executable path cannot be read.
const BINARY_FALLBACK: &str = "pi-harbor-computer-use";

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> Boolean;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> Boolean;
    fn CGRequestScreenCaptureAccess() -> Boolean;
    fn CGSessionCopyCurrentDictionary() -> *const c_void;
}

// `IsSecureEventInputEnabled` is only declared by Carbon's HIToolbox. It is the one
// public way to see whether some other process turned secure input on, which
// silences synthetic keystrokes for the whole session.
#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn IsSecureEventInputEnabled() -> Boolean;
}

/// The grants this backend can observe, and the derived facts the capability block
/// needs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Grants {
    /// `AXIsProcessTrusted()`: the Accessibility grant, which gates both the AX
    /// tree and posting input to other applications.
    pub accessibility: bool,
    /// `CGPreflightScreenCaptureAccess()`: the screen-recording grant.
    pub capture: bool,
    /// A window-server session exists at all (false over ssh or in a daemon).
    pub window_server: bool,
    /// `CGWindowListCopyWindowInfo` answered, which per-window capture needs.
    pub window_list: bool,
    /// Some process turned secure event input on, which silences synthetic keys.
    pub secure_input: bool,
}

impl Grants {
    /// The `cu.init` capability block, derived from the probes only.
    pub fn capabilities(&self) -> Capabilities {
        Capabilities {
            accessibility: self.accessibility,
            // Posting an event that another application accepts is exactly what the
            // Accessibility grant authorizes.
            synthetic_input: self.accessibility,
            capture: self.capture,
            per_window_capture: self.capture && self.window_server && self.window_list,
        }
    }
}

/// Probe every grant now.
pub fn probe() -> Grants {
    let window_server = window_server_available();
    Grants {
        accessibility: window_server && ax_is_process_trusted(),
        capture: window_server && preflight_screen_capture(),
        window_server,
        window_list: window_server && super::windows::window_list_is_available(),
        secure_input: secure_event_input_enabled(),
    }
}

/// Whether this process may drive another application through Accessibility.
fn ax_is_process_trusted() -> bool {
    // SAFETY: the call takes no arguments and touches no memory.
    unsafe { AXIsProcessTrusted() != 0 }
}

/// Whether this process holds the screen-recording grant (macOS 10.15+).
fn preflight_screen_capture() -> bool {
    // SAFETY: the call takes no arguments and touches no memory.
    unsafe { CGPreflightScreenCaptureAccess() != 0 }
}

/// Asks the system for the screen-recording grant. Shown once per process launch;
/// the host decides when to call it, this backend only reports.
pub fn request_screen_capture() -> bool {
    // SAFETY: the call takes no arguments and touches no memory.
    unsafe { CGRequestScreenCaptureAccess() != 0 }
}

/// Whether this process runs inside a window-server session. `false` when it does
/// not (ssh, a LaunchDaemon), which makes every observation impossible.
fn window_server_available() -> bool {
    // SAFETY: the call takes no arguments; it returns a +1 dictionary or NULL.
    let Some(session) = Cf::owned(unsafe { CGSessionCopyCurrentDictionary() }) else {
        return false;
    };
    // A console session that has not finished logging in has no usable display.
    session
        .dict_get("kCGSessionLoginDoneKey")
        .and_then(|done| done.as_bool())
        .unwrap_or(true)
}

/// Whether any process enabled secure event input, which silences synthetic keys.
fn secure_event_input_enabled() -> bool {
    // SAFETY: Carbon's probe takes no arguments.
    unsafe { IsSecureEventInputEnabled() != 0 }
}

/// The grant a failing operation needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Grant {
    Accessibility,
    ScreenCapture,
}

impl Grant {
    /// System Settings pane that holds this grant.
    pub fn pane(self) -> &'static str {
        match self {
            Self::Accessibility => ACCESSIBILITY_PANE,
            Self::ScreenCapture => SCREEN_CAPTURE_PANE,
        }
    }

    /// Model-facing instruction: which pane, which app, and what to do next.
    pub fn hint(self) -> String {
        let binary = binary_label();
        match self {
            Self::Accessibility => format!(
                "Grant Accessibility to {binary} in System Settings → {ACCESSIBILITY_PANE}, \
                 then re-observe. If {binary} is not listed, add the app that launched it \
                 (the terminal, or PI-Desktop when the host spawned it)."
            ),
            Self::ScreenCapture => format!(
                "Grant Screen Recording to {binary} in System Settings → {SCREEN_CAPTURE_PANE}, \
                 then re-observe. If {binary} is not listed, add the app that launched it."
            ),
        }
    }
}

/// The typed refusal for a missing grant.
pub fn denied(grant: Grant) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::PermissionDenied,
        format!(
            "the {} grant is missing or was revoked",
            match grant {
                Grant::Accessibility => "Accessibility",
                Grant::ScreenCapture => "Screen Recording",
            }
        ),
    )
    .with_hint(grant.hint())
}

/// Name of this executable, as TCC would show it in System Settings.
pub fn binary_label() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| BINARY_FALLBACK.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grants(accessibility: bool, capture: bool) -> Grants {
        Grants {
            accessibility,
            capture,
            window_server: true,
            window_list: true,
            secure_input: false,
        }
    }

    #[test]
    fn capabilities_follow_the_probes() {
        let none = grants(false, false).capabilities();
        assert!(!none.accessibility);
        assert!(!none.synthetic_input);
        assert!(!none.capture);
        assert!(!none.per_window_capture);

        // Accessibility alone powers AX and synthetic input, not capture.
        let ax_only = grants(true, false).capabilities();
        assert!(ax_only.accessibility);
        assert!(ax_only.synthetic_input);
        assert!(!ax_only.capture);
        assert!(!ax_only.per_window_capture);

        let both = grants(true, true).capabilities();
        assert!(both.capture);
        assert!(both.per_window_capture);
    }

    #[test]
    fn per_window_capture_needs_capture_and_a_window_list() {
        let mut state = grants(true, true);
        assert!(state.capabilities().per_window_capture);
        state.window_list = false;
        assert!(!state.capabilities().per_window_capture);
        state.window_list = true;
        state.window_server = false;
        assert!(!state.capabilities().per_window_capture);
    }

    #[test]
    fn the_denial_names_the_pane_and_the_binary() {
        let error = denied(Grant::Accessibility);
        assert_eq!(error.code, ErrorCode::PermissionDenied);
        assert_eq!(error.code.as_str(), "COMPUTER_PERMISSION_DENIED");
        assert!(error.hint.contains(ACCESSIBILITY_PANE));
        assert!(error.hint.contains(&binary_label()));
        assert!(!error.hint.contains(SCREEN_CAPTURE_PANE));

        let capture = denied(Grant::ScreenCapture);
        assert_eq!(capture.code, ErrorCode::PermissionDenied);
        assert!(capture.hint.contains(SCREEN_CAPTURE_PANE));
        assert!(capture.hint.contains("Screen Recording"));
        assert!(capture.message.contains("Screen Recording"));
    }

    #[test]
    fn pane_names_match_the_grant() {
        assert_eq!(Grant::Accessibility.pane(), ACCESSIBILITY_PANE);
        assert_eq!(Grant::ScreenCapture.pane(), SCREEN_CAPTURE_PANE);
        assert!(ACCESSIBILITY_PANE.starts_with("Privacy & Security"));
        assert!(SCREEN_CAPTURE_PANE.starts_with("Privacy & Security"));
        assert!(Grant::Accessibility.hint().contains("System Settings"));
        assert!(Grant::ScreenCapture.hint().contains("System Settings"));
    }

    #[test]
    fn on_this_machine_the_probe_answers_without_panicking() {
        // The probe must be total: whatever the grants are, it returns a struct and
        // never invents a capability the probe did not see.
        let state = probe();
        assert_eq!(state.capabilities().accessibility, state.accessibility);
        assert_eq!(state.capabilities().synthetic_input, state.accessibility);
        assert_eq!(state.capabilities().capture, state.capture);
        if !state.window_server {
            assert!(!state.accessibility);
            assert!(!state.capture);
        }
    }
}
