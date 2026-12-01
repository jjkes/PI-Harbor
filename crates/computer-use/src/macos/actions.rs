//! The action loop: validation, grants, execution, and the per-action outcome.
//!
//! This module mirrors the shape of `fixture.rs` on purpose — the same `Step`
//! (outcome plus one deterministic hint), the same refusal order, the same
//! "first hint wins" rule — so a caller cannot tell which backend answered except
//! by the capabilities it was told about.
//!
//! Order of checks for one action: the grant it needs, then the coordinate
//! contract, then the element cache, and only then the OS. That is what makes a
//! missing grant a `COMPUTER_PERMISSION_DENIED` naming the pane instead of a
//! silent no-op, and what keeps a stale id from reaching another application.
use crate::coords;
use crate::policy::{self, ConfirmationClass};
use crate::protocol::{Action, ActionOutcome, ErrorCode, Outcome};
use crate::snapshot::{self, AxElement};

use super::ax::{self, AxRef};
use super::cf::{cf_boolean, cf_string, CGPoint, Cf};
use super::input;
use super::permissions::{Grant, Grants};
use super::windows;
use super::{window_listing, MacBackend};

/// `AXPress`, the action a click on a button means.
const AX_PRESS: &str = "AXPress";
/// `AXConfirm`, what table rows and some text wells answer instead of `AXPress`.
const AX_CONFIRM: &str = "AXConfirm";
/// `AXRaise`, which brings a window forward inside its application.
const AX_RAISE: &str = "AXRaise";

impl MacBackend {
    pub(super) fn apply(&mut self, index: usize, action: &Action, grants: Grants) -> Step {
        let kind = action.kind().to_string();
        match action {
            Action::Wait { ms } => {
                std::thread::sleep(std::time::Duration::from_millis(
                    ms.unwrap_or(policy::DEFAULT_WAIT_MS),
                ));
                Step::ok(index, kind)
            }
            Action::ListWindows => Step::ok(index, kind).with_hint(window_listing()),
            Action::Screenshot => {
                if grants.capture {
                    // The image itself rides on the re-observation every call ends
                    // with, so there is nothing to capture twice.
                    Step::ok(index, kind)
                } else {
                    Step::failed(index, kind, ErrorCode::PermissionDenied)
                        .with_hint(Grant::ScreenCapture.hint())
                }
            }
            Action::Move { x, y } => {
                // The grant comes first: a missing Accessibility grant is what the
                // user has to fix, and it blocks the coordinate mapping anyway.
                if let Some(step) = require_input(index, &kind, grants) {
                    return step;
                }
                let point = match self.mapped_point(index, &kind, *x, *y) {
                    Ok(point) => point,
                    Err(step) => return step,
                };
                let Some(source) = self.source() else {
                    return Step::failed(index, kind, ErrorCode::ControllerUnavailable);
                };
                input::move_to(source, point);
                Step::ok(index, kind)
            }
            Action::Click {
                x,
                y,
                button,
                keys,
                count,
            } => {
                if let Some(step) = require_input(index, &kind, grants) {
                    return step;
                }
                let point = match self.mapped_point(index, &kind, *x, *y) {
                    Ok(point) => point,
                    Err(step) => return step,
                };
                let modifiers = match policy::parse_modifiers(keys) {
                    Ok(modifiers) => modifiers,
                    Err(error) => {
                        return Step::failed(index, kind, ErrorCode::InvalidRequest)
                            .with_hint(error.to_string())
                    }
                };
                let Some(source) = self.source() else {
                    return Step::failed(index, kind, ErrorCode::ControllerUnavailable);
                };
                input::click(source, point, *button, &modifiers, count.unwrap_or(1));
                Step::ok(index, kind)
            }
            Action::Drag { path } => {
                if let Some(step) = require_input(index, &kind, grants) {
                    return step;
                }
                let mut points = Vec::with_capacity(path.len());
                for point in path {
                    match self.mapped_point(index, &kind, point.x, point.y) {
                        Ok(point) => points.push(point),
                        Err(step) => return step,
                    }
                }
                let Some(source) = self.source() else {
                    return Step::failed(index, kind, ErrorCode::ControllerUnavailable);
                };
                input::drag(source, &points);
                Step::ok(index, kind)
            }
            Action::Scroll {
                x,
                y,
                scroll_x,
                scroll_y,
                unit,
            } => {
                if let Some(step) = require_input(index, &kind, grants) {
                    return step;
                }
                let point = match self.mapped_point(index, &kind, *x, *y) {
                    Ok(point) => point,
                    Err(step) => return step,
                };
                let Some(source) = self.source() else {
                    return Step::failed(index, kind, ErrorCode::ControllerUnavailable);
                };
                input::scroll(source, point, *scroll_x, *scroll_y, *unit);
                Step::ok(index, kind)
            }
            Action::Type { text } => {
                if let Some(step) = require_keyboard(index, &kind, grants) {
                    return step;
                }
                if self.focus_is_secure() {
                    return Step::failed(index, kind, ErrorCode::SecureField).with_hint(
                        "Ask the user to type the secret themselves; a password field is never \
                         filled by the agent.",
                    );
                }
                let Some(source) = self.source() else {
                    return Step::failed(index, kind, ErrorCode::ControllerUnavailable);
                };
                if input::type_text(source, text) {
                    Step::ok(index, kind)
                } else {
                    Step::failed(index, kind, ErrorCode::InvalidRequest)
                        .with_hint("The text was empty; nothing was typed.")
                }
            }
            Action::Keypress { keys } => {
                if let Some(step) = require_keyboard(index, &kind, grants) {
                    return step;
                }
                let chord = match policy::parse_chord(keys) {
                    Ok(chord) => chord,
                    Err(error) => {
                        return Step::failed(index, kind, ErrorCode::InvalidRequest)
                            .with_hint(error.to_string())
                    }
                };
                let Some(source) = self.source() else {
                    return Step::failed(index, kind, ErrorCode::ControllerUnavailable);
                };
                if input::press_chord(source, &chord) {
                    Step::ok(index, kind)
                } else {
                    Step::failed(index, kind, ErrorCode::InvalidRequest)
                        .with_hint("The chord does not name a key this backend can press.")
                }
            }
            Action::PressElement { element_id } => self.press_element(index, kind, element_id),
            Action::SetValue { element_id, text } => self.set_value(index, kind, element_id, text),
            Action::FocusElement { element_id } => self.focus_element(index, kind, element_id),
            Action::SelectRow { element_id } => self.select_row(index, kind, element_id),
            Action::FocusWindow { window_id } => self.focus_window(index, kind, window_id),
            Action::LaunchApp { app_id } => self.launch_app(index, kind, app_id),
        }
    }

    /// Grid → display points, with the coordinate contract as the only authority.
    fn mapped_point(&self, index: usize, kind: &str, x: f64, y: f64) -> Result<CGPoint, Step> {
        let space = self.space.as_ref().ok_or_else(|| {
            Step::failed(index, kind.to_string(), ErrorCode::SurfaceUnsupported)
                .with_hint("Call cu.observe first; there is no coordinate space yet.")
        })?;
        match coords::grid_to_points(space, x, y) {
            Ok(point) => Ok(CGPoint {
                x: point.x,
                y: point.y,
            }),
            Err(error) => Err(Step::failed(index, kind.to_string(), error.code())
                .with_hint("Re-observe; the grid is the only coordinate space.")),
        }
    }

    /// The event source, created on first use so `cu.init` posts nothing.
    fn source(&mut self) -> Option<&input::EventSource> {
        if self.source.is_none() {
            self.source = input::EventSource::new();
        }
        self.source.as_ref()
    }

    fn focused_element(&self) -> Option<&AxElement> {
        self.rendered.get(self.focused.as_deref()?)
    }

    /// Whether the focused element is a password field, which forbids `type`.
    fn focus_is_secure(&self) -> bool {
        self.focused_element()
            .is_some_and(snapshot::is_secure_field)
    }

    fn press_element(&self, index: usize, kind: String, element_id: &str) -> Step {
        let Some(element) = self.rendered.get(element_id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_hint("Re-observe and pick an id from the fresh tree.");
        };
        if let Some(class) = policy::classify_confirmation(
            Some(&element.role),
            element.name.as_deref(),
            self.app.as_ref().map(|app| app.name.as_str()),
        ) {
            return Step::failed(index, kind, ErrorCode::ConfirmationRequired)
                .with_hint(confirmation_hint(class, element));
        }
        let disabled = disabled_hint(element);
        let Some(handle) = self.handles.get(element_id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_optional_hint(disabled);
        };
        let error = perform_action(handle, AX_PRESS);
        match error {
            ax::AX_ERROR_SUCCESS => Step::ok(index, kind).with_optional_hint(disabled),
            code => {
                Step::failed(index, kind, ax::error_code_for(code)).with_optional_hint(disabled)
            }
        }
    }

    fn set_value(&self, index: usize, kind: String, element_id: &str, text: &str) -> Step {
        let Some(element) = self.rendered.get(element_id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_hint("Re-observe and pick an id from the fresh tree.");
        };
        // Refused from the cached element, before AX is asked anything: the value of
        // a secure field must never be written by the agent (§ 9.4 rule 2).
        if snapshot::is_secure_field(element) {
            return Step::failed(index, kind, ErrorCode::SecureField)
                .with_hint("Ask the user to type the secret themselves.");
        }
        let disabled = disabled_hint(element);
        let Some(handle) = self.handles.get(element_id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_optional_hint(disabled);
        };
        let error = set_string_attribute(handle, "AXValue", text);
        match error {
            ax::AX_ERROR_SUCCESS => Step::ok(index, kind).with_optional_hint(disabled),
            code => {
                let step = Step::failed(index, kind, ax::error_code_for(code));
                match disabled {
                    Some(hint) => step.with_hint(hint),
                    None => step.with_hint(
                        "The element has no settable value; focus it and use type instead.",
                    ),
                }
            }
        }
    }

    fn focus_element(&self, index: usize, kind: String, element_id: &str) -> Step {
        let Some(handle) = self.handles.get(element_id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_hint("Re-observe and pick an id from the fresh tree.");
        };
        let error = set_bool_attribute(handle, "AXFocused", true);
        if error == ax::AX_ERROR_SUCCESS {
            Step::ok(index, kind)
        } else {
            Step::failed(index, kind, ax::error_code_for(error))
                .with_hint("This element cannot take focus; press it instead.")
        }
    }

    fn select_row(&self, index: usize, kind: String, element_id: &str) -> Step {
        let Some(handle) = self.handles.get(element_id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_hint("Re-observe and pick an id from the fresh tree.");
        };
        let mut error = perform_action(handle, AX_PRESS);
        if error == ax::AX_ERROR_ACTION_UNSUPPORTED {
            error = perform_action(handle, AX_CONFIRM);
        }
        if error == ax::AX_ERROR_SUCCESS {
            Step::ok(index, kind)
        } else {
            Step::failed(index, kind, ax::error_code_for(error))
        }
    }

    fn focus_window(&self, index: usize, kind: String, window_id: &str) -> Step {
        if self
            .window
            .as_ref()
            .is_some_and(|window| window.id == window_id)
        {
            return Step::ok(index, kind);
        }
        let Some(id) = windows::parse_id(window_id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_hint("Use the id from the observation's window field.");
        };
        let Some(info) = windows::describe(id) else {
            return Step::failed(index, kind, ErrorCode::ElementNotFound)
                .with_hint("That window is gone; re-observe to see what is on screen.");
        };
        let Some(app) = AxRef::application(info.pid) else {
            return Step::failed(index, kind, ErrorCode::PermissionDenied)
                .with_hint(Grant::Accessibility.hint());
        };
        let error = set_bool_attribute(&app, "AXFrontmost", true);
        if error != ax::AX_ERROR_SUCCESS {
            return Step::failed(index, kind, ax::error_code_for(error))
                .with_hint(Grant::Accessibility.hint());
        }
        // Activating the application is the effect that matters; raising the exact
        // window is best effort because AX titles are often empty.
        if let Some(window) = ax::windows_of(&app)
            .into_iter()
            .find(|candidate| ax::window_title(candidate).as_deref() == Some(info.title.as_str()))
        {
            perform_action(&window, AX_RAISE);
        }
        Step::ok(index, kind)
    }

    fn launch_app(&self, index: usize, kind: String, app_id: &str) -> Step {
        if super::apps::open(app_id) {
            Step::ok(index, kind)
        } else {
            Step::failed(index, kind, ErrorCode::ElementNotFound).with_hint(format!(
                "No installed application with bundle id {app_id:?}; ask the user which app to use."
            ))
        }
    }
}

/// Invokes one AX action (`AXPress`, `AXRaise`, `AXConfirm`, …).
fn perform_action(element: &AxRef, action: &str) -> i32 {
    match cf_string(action) {
        Some(action) => element.perform(&action),
        None => ax::AX_ERROR_ACTION_UNSUPPORTED,
    }
}

/// Writes a string attribute such as `AXValue`.
fn set_string_attribute(element: &AxRef, name: &str, text: &str) -> i32 {
    let (Some(name), Some(value)) = (cf_string(name), cf_string(text)) else {
        return ax::AX_ERROR_ATTRIBUTE_UNSUPPORTED;
    };
    element.set_attribute(&name, &value)
}

/// Writes a boolean attribute such as `AXFocused` or `AXFrontmost`.
fn set_bool_attribute(element: &AxRef, name: &str, value: bool) -> i32 {
    let (Some(name), Some(value)): (Option<Cf>, Option<Cf>) = (cf_string(name), cf_boolean(value))
    else {
        return ax::AX_ERROR_ATTRIBUTE_UNSUPPORTED;
    };
    element.set_attribute(&name, &value)
}

/// One action's outcome plus the deterministic hint the model should read next.
pub(super) struct Step {
    pub(super) outcome: ActionOutcome,
    pub(super) hint: Option<String>,
}

impl Step {
    fn ok(index: usize, action_type: String) -> Self {
        Self {
            outcome: ActionOutcome {
                index,
                action_type,
                outcome: Outcome::Ok,
                error: None,
            },
            hint: None,
        }
    }

    fn failed(index: usize, action_type: String, code: ErrorCode) -> Self {
        Self {
            outcome: ActionOutcome {
                index,
                action_type,
                outcome: Outcome::Failed,
                error: Some(code.as_str().to_string()),
            },
            hint: Some(code.hint().to_string()),
        }
    }

    fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    fn with_optional_hint(mut self, hint: Option<String>) -> Self {
        if hint.is_some() {
            self.hint = hint;
        }
        self
    }
}

fn require_input(index: usize, kind: &str, grants: Grants) -> Option<Step> {
    if grants.accessibility {
        return None;
    }
    Some(
        Step::failed(index, kind.to_string(), ErrorCode::PermissionDenied)
            .with_hint(Grant::Accessibility.hint()),
    )
}

fn require_keyboard(index: usize, kind: &str, grants: Grants) -> Option<Step> {
    if let Some(step) = require_input(index, kind, grants) {
        return Some(step);
    }
    if grants.secure_input {
        return Some(
            Step::failed(index, kind.to_string(), ErrorCode::SecureInputMode).with_hint(
                "Some process enabled secure event input, which blocks synthetic keystrokes; \
                 ask the user to close the password prompt or the secure field's app.",
            ),
        );
    }
    None
}

/// Deterministic confirmation sentence, the same shape `fixture.rs` produces.
fn confirmation_hint(class: ConfirmationClass, element: &AxElement) -> String {
    let name = element.name.as_deref().unwrap_or("unnamed element");
    let class = class.as_str();
    if element.enabled {
        format!("{name:?} is a {class} action; ask the user to confirm before pressing it")
    } else {
        format!("{name:?} is a {class} action and is still disabled; ask the user to confirm")
    }
}

fn disabled_hint(element: &AxElement) -> Option<String> {
    if element.enabled {
        return None;
    }
    let name = element.name.as_deref().unwrap_or("element");
    Some(format!(
        "{} {:?} is disabled; the form is probably waiting for another field",
        element.id, name
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::controller::Backend;
    use crate::protocol::{AppRef, MouseButton, PerformParams};
    use std::collections::BTreeMap;

    /// A backend that has an observation without having touched the OS: one secure
    /// field with no live handle, so only the cached-element checks can run.
    fn seeded(app_id: &str, app_name: &str) -> MacBackend {
        let mut backend = MacBackend::new();
        backend.app = Some(AppRef {
            id: app_id.to_string(),
            name: app_name.to_string(),
            bundle_path: None,
        });
        let mut password = AxElement::new("AXTextField", Some("Password"));
        password.subrole = Some(ax::SECURE_SUBROLE.to_string());
        password.value = None;
        backend.rendered = BTreeMap::from([("e2".to_string(), password)]);
        backend.focused = Some("e2".to_string());
        backend
    }

    fn grid_space() -> crate::coords::ScreenSpace {
        crate::coords::ScreenSpace {
            space_id: "s1".to_string(),
            grid_width: 1280,
            grid_height: 800,
            scale: 1.0,
            display_count: 1,
            captured_at: 1,
            origin: crate::coords::Point::default(),
        }
    }

    #[test]
    fn sensitive_apps_are_refused_before_any_action_runs() {
        let mut backend = seeded("com.apple.Terminal", "Terminal");
        let error = backend
            .perform(&PerformParams {
                snapshot_id: "irrelevant-to-the-backend".to_string(),
                actions: vec![Action::Wait { ms: Some(1) }],
                grant: None,
            })
            .expect_err("terminal is on the deny list");
        assert_eq!(error.code, ErrorCode::SensitiveApp);
        assert!(error.message.contains("Terminal"));
        assert!(error.hint.contains("ask the user"));

        // The same backend under an ordinary identity gets past the deny list; the
        // wait itself never reaches the OS.
        let mut allowed = seeded("com.example.Fixture", "Fixture");
        let report = allowed.perform(&PerformParams {
            snapshot_id: "irrelevant-to-the-backend".to_string(),
            actions: vec![Action::Wait { ms: Some(1) }],
            grant: None,
        });
        // Without the Accessibility grant the trailing observation refuses, which is
        // the documented behaviour of a machine that has not been granted anything.
        match report {
            Ok(report) => assert_eq!(report.executed[0].outcome, Outcome::Ok),
            Err(error) => assert_eq!(error.code, ErrorCode::PermissionDenied),
        }
    }

    #[test]
    fn a_secure_field_refuses_set_value_before_ax_is_asked() {
        let mut backend = seeded("com.example.Fixture", "Fixture");
        let step = backend.apply(
            0,
            &Action::SetValue {
                element_id: "e2".to_string(),
                text: "hunter2".to_string(),
            },
            Grants {
                accessibility: true,
                ..Grants::default()
            },
        );
        assert_eq!(step.outcome.outcome, Outcome::Failed);
        assert_eq!(step.outcome.error.as_deref(), Some("COMPUTER_SECURE_FIELD"));
        assert!(step.hint.unwrap_or_default().contains("user"));

        // Typing while the password field has focus is refused the same way.
        let step = backend.apply(
            0,
            &Action::Type {
                text: "hunter2".to_string(),
            },
            Grants {
                accessibility: true,
                ..Grants::default()
            },
        );
        assert_eq!(step.outcome.error.as_deref(), Some("COMPUTER_SECURE_FIELD"));
    }

    #[test]
    fn missing_grants_and_secure_input_become_typed_outcomes() {
        let mut backend = seeded("com.example.Fixture", "Fixture");
        let step = backend.apply(
            0,
            &Action::Click {
                x: 10.0,
                y: 10.0,
                button: MouseButton::Left,
                keys: Vec::new(),
                count: None,
            },
            Grants::default(),
        );
        assert_eq!(
            step.outcome.error.as_deref(),
            Some("COMPUTER_PERMISSION_DENIED")
        );
        assert!(step
            .hint
            .unwrap_or_default()
            .contains(super::super::permissions::ACCESSIBILITY_PANE));

        let step = backend.apply(
            0,
            &Action::Keypress {
                keys: vec!["ENTER".to_string()],
            },
            Grants {
                accessibility: true,
                secure_input: true,
                ..Grants::default()
            },
        );
        assert_eq!(
            step.outcome.error.as_deref(),
            Some("COMPUTER_SECURE_INPUT_MODE")
        );

        // A screenshot without the capture grant is refused per action.
        let step = backend.apply(0, &Action::Screenshot, Grants::default());
        assert_eq!(
            step.outcome.error.as_deref(),
            Some("COMPUTER_PERMISSION_DENIED")
        );
        assert!(step
            .hint
            .unwrap_or_default()
            .contains(super::super::permissions::SCREEN_CAPTURE_PANE));
    }

    #[test]
    fn out_of_grid_coordinates_are_rejected_before_input_is_posted() {
        let mut backend = seeded("com.example.Fixture", "Fixture");
        backend.space = Some(grid_space());
        let step = backend.apply(
            0,
            &Action::Move { x: 5000.0, y: 10.0 },
            Grants {
                accessibility: true,
                ..Grants::default()
            },
        );
        assert_eq!(
            step.outcome.error.as_deref(),
            Some("COMPUTER_COORDINATE_OUT_OF_RANGE")
        );

        // A drag whose last point is outside the grid is refused as well, before any
        // button goes down.
        let step = backend.apply(
            0,
            &Action::Drag {
                path: vec![
                    crate::coords::Point { x: 1.0, y: 1.0 },
                    crate::coords::Point { x: -5.0, y: -5.0 },
                ],
            },
            Grants {
                accessibility: true,
                ..Grants::default()
            },
        );
        assert_eq!(
            step.outcome.error.as_deref(),
            Some("COMPUTER_COORDINATE_OUT_OF_RANGE")
        );
    }

    #[test]
    fn unknown_element_ids_never_reach_the_os() {
        let mut backend = seeded("com.example.Fixture", "Fixture");
        for action in [
            Action::PressElement {
                element_id: "e999999".to_string(),
            },
            Action::SetValue {
                element_id: "e999999".to_string(),
                text: "x".to_string(),
            },
            Action::FocusElement {
                element_id: "e999999".to_string(),
            },
            Action::SelectRow {
                element_id: "e999999".to_string(),
            },
        ] {
            let step = backend.apply(
                0,
                &action,
                Grants {
                    accessibility: true,
                    ..Grants::default()
                },
            );
            assert_eq!(
                step.outcome.error.as_deref(),
                Some("COMPUTER_ELEMENT_NOT_FOUND"),
                "{}",
                action.kind()
            );
        }
    }

    #[test]
    fn the_first_hint_of_a_batch_is_the_one_reported() {
        let mut backend = seeded("com.example.Fixture", "Fixture");
        // The unknown element always produces a hint, and it comes before the
        // window listing of the next action.
        let report = backend.perform(&PerformParams {
            snapshot_id: "irrelevant".to_string(),
            actions: vec![
                Action::PressElement {
                    element_id: "e999999".to_string(),
                },
                Action::ListWindows,
                Action::Wait { ms: Some(1) },
                Action::Wait { ms: Some(1) },
            ],
            grant: None,
        });
        match report {
            Ok(report) => {
                assert_eq!(
                    report.executed[0].error.as_deref(),
                    Some("COMPUTER_ELEMENT_NOT_FOUND")
                );
                let hint = report.hint.unwrap_or_default();
                assert!(hint.contains("Re-observe"), "{hint}");
                assert!(!hint.contains("on-screen windows"), "{hint}");
            }
            // Without the Accessibility grant the trailing observation refuses.
            Err(error) => assert_eq!(error.code, ErrorCode::PermissionDenied),
        }
    }
}
