//! Deterministic in-memory backend for P0 (design § 15): one app, one window, a
//! form, a secure field and a long list.
//!
//! The fixture exists so the whole tool → controller → result path — ids,
//! snapshot hashing, staleness, confirmation, redaction, list collapsing — is
//! exercised before any native backend exists. It reports no capture and no
//! synthetic input, because claiming otherwise would let the caller plan an
//! action this build cannot perform.
use std::collections::BTreeMap;

use crate::controller::{Backend, PerformReport, Snapshot};
use crate::coords::{self, Point, ScreenSpace};
use crate::policy::{self, ConfirmationClass};
use crate::protocol::{
    self, Action, ActionOutcome, AppInfo, AppRef, Capabilities, Cursor, ErrorCode, Frame,
    InitParams, InitResult, ObserveParams, Outcome, PerformParams, ProtocolError, StopParams,
    StopResult, WindowRef,
};
use crate::snapshot::{self, AxElement, RenderedSnapshot};

pub const APP_ID: &str = "com.example.Fixture";
pub const APP_NAME: &str = "Fixture";
pub const WINDOW_ID: &str = "w1";
pub const WINDOW_TITLE: &str = "Fixture — Form";
pub const SPACE_ID: &str = "fixture-s1";
pub const GRID_WIDTH: u32 = 1280;
pub const GRID_HEIGHT: u32 = 800;
pub const ROW_COUNT: usize = 60;
const CAPTURED_AT: i64 = 1_790_000_000_000;
/// The fake tree really does hold a secret, so the renderer's redaction path is
/// exercised on every observation.
const SECRET: &str = "correct-horse-battery";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Field {
    Email,
    Password,
}

/// A fake desktop that behaves like a backend without touching one.
#[derive(Debug, Clone)]
pub struct FixtureBackend {
    app_id: String,
    app_name: String,
    space: ScreenSpace,
    email: String,
    submit_enabled: bool,
    focused: Option<Field>,
    selected_row: Option<String>,
}

impl Default for FixtureBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl FixtureBackend {
    pub fn new() -> Self {
        Self::with_app(APP_ID, APP_NAME)
    }

    /// Same fake desktop under a different app identity, so the deny list and the
    /// confirmation classifier can be exercised without a second backend.
    pub fn with_app(id: &str, name: &str) -> Self {
        Self {
            app_id: id.to_string(),
            app_name: name.to_string(),
            space: ScreenSpace {
                space_id: SPACE_ID.to_string(),
                grid_width: GRID_WIDTH,
                grid_height: GRID_HEIGHT,
                scale: 1.0,
                display_count: 1,
                captured_at: CAPTURED_AT,
                origin: Point::default(),
            },
            email: String::new(),
            submit_enabled: false,
            focused: None,
            selected_row: None,
        }
    }

    pub fn app_id(&self) -> &str {
        &self.app_id
    }

    pub fn email(&self) -> &str {
        &self.email
    }

    pub fn submit_enabled(&self) -> bool {
        self.submit_enabled
    }

    pub fn selected_row(&self) -> Option<&str> {
        self.selected_row.as_deref()
    }

    fn window_frame(&self) -> Frame {
        Frame {
            x: 0.0,
            y: 0.0,
            width: f64::from(GRID_WIDTH),
            height: f64::from(GRID_HEIGHT),
        }
    }

    fn tree(&self) -> AxElement {
        let mut email = AxElement::new("AXTextField", Some("Email"))
            .with_frame(Frame {
                x: 40.0,
                y: 120.0,
                width: 300.0,
                height: 28.0,
            })
            .with_value(&self.email);
        if self.focused == Some(Field::Email) {
            email = email.focused();
        }

        let mut password = AxElement::new("AXTextField", Some("Password"))
            .with_frame(Frame {
                x: 40.0,
                y: 160.0,
                width: 300.0,
                height: 28.0,
            })
            .with_value(SECRET);
        password.subrole = Some("AXSecureTextField".to_string());
        if self.focused == Some(Field::Password) {
            password = password.focused();
        }

        let mut submit = AxElement::new("AXButton", Some("Submit"))
            .with_frame(Frame {
                x: 40.0,
                y: 200.0,
                width: 120.0,
                height: 32.0,
            })
            .with_actions(&["AXPress"]);
        if !self.submit_enabled {
            submit = submit.disabled();
        }

        let rows: Vec<AxElement> = (1..=ROW_COUNT)
            .map(|index| {
                AxElement::new("AXRow", Some(&format!("Row {index}"))).with_frame(Frame {
                    x: 10.0,
                    y: 240.0 + ((index as f64) - 1.0) * 24.0,
                    width: 600.0,
                    height: 24.0,
                })
            })
            .collect();

        AxElement::new("AXWindow", Some(WINDOW_TITLE))
            .with_frame(self.window_frame())
            .with_children(vec![
                AxElement::new("AXStaticText", Some("Email")).with_frame(email.frame),
                email,
                password,
                submit,
                AxElement::new("AXList", Some("Results")).with_children(rows),
            ])
    }

    fn rendered(&self) -> RenderedSnapshot {
        snapshot::render_snapshot(&self.tree())
    }

    fn elements(&self) -> BTreeMap<String, AxElement> {
        self.rendered().elements
    }

    fn lookup(&self, element_id: &str) -> Option<AxElement> {
        self.elements().get(element_id).cloned()
    }

    fn apply(&mut self, index: usize, action: &Action) -> Step {
        let kind = action.kind().to_string();
        match action {
            Action::SetValue { element_id, text } => match self.lookup(element_id) {
                Some(element) if snapshot::is_secure_field(&element) => {
                    Step::failed(index, kind, ErrorCode::SecureField)
                }
                Some(element) if element.role.eq_ignore_ascii_case("AXTextField") => {
                    self.email = text.clone();
                    self.submit_enabled = true;
                    Step::ok(index, kind)
                }
                _ => Step::failed(index, kind, ErrorCode::ElementNotFound),
            },
            Action::PressElement { element_id } => match self.lookup(element_id) {
                Some(element) if element.role.eq_ignore_ascii_case("AXButton") => {
                    let class = policy::classify_confirmation(
                        Some(&element.role),
                        element.name.as_deref(),
                        Some(&self.app_name),
                    );
                    match class {
                        // A submit is consequential whether or not it is enabled
                        // yet, so the card comes before any effect (§ 9.4 rule 3).
                        Some(class) => Step::failed(index, kind, ErrorCode::ConfirmationRequired)
                            .with_hint(describe_confirmation(class, &element, self.submit_enabled)),
                        None => Step::ok(index, kind),
                    }
                }
                Some(element) if element.role.eq_ignore_ascii_case("AXRow") => {
                    self.selected_row = Some(element.id.clone());
                    Step::ok(index, kind)
                }
                // The element exists but exposes nothing the fixture can press.
                _ => Step::failed(index, kind, ErrorCode::ElementNotFound),
            },
            Action::FocusElement { element_id } => match self.lookup(element_id) {
                Some(element) if element.role.eq_ignore_ascii_case("AXTextField") => {
                    self.focused = match element.name.as_deref() {
                        Some("Password") => Some(Field::Password),
                        _ => Some(Field::Email),
                    };
                    Step::ok(index, kind)
                }
                _ => Step::failed(index, kind, ErrorCode::ElementNotFound),
            },
            Action::SelectRow { element_id } => match self.lookup(element_id) {
                Some(element) if element.role.eq_ignore_ascii_case("AXRow") => {
                    self.selected_row = Some(element.id.clone());
                    Step::ok(index, kind)
                }
                _ => Step::failed(index, kind, ErrorCode::ElementNotFound),
            },
            Action::Type { .. } => {
                if self.focused == Some(Field::Password) {
                    Step::failed(index, kind, ErrorCode::SecureField)
                } else {
                    Step::failed(index, kind, ErrorCode::SurfaceUnsupported)
                }
            }
            Action::Keypress { .. } | Action::Screenshot => {
                Step::failed(index, kind, ErrorCode::SurfaceUnsupported)
            }
            Action::Click { .. } | Action::Move { .. } | Action::Scroll { .. } => {
                // Coordinates still face the grid contract before the fixture
                // admits it has no way to synthesize them.
                match action.grid_target() {
                    Some(point) => match coords::grid_to_points(&self.space, point.x, point.y) {
                        Ok(_) => Step::failed(index, kind, ErrorCode::SurfaceUnsupported),
                        Err(error) => Step::failed(index, kind, error.code()),
                    },
                    None => Step::failed(index, kind, ErrorCode::SurfaceUnsupported),
                }
            }
            Action::Drag { path } => {
                for point in path {
                    if let Err(error) = coords::grid_to_points(&self.space, point.x, point.y) {
                        return Step::failed(index, kind, error.code());
                    }
                }
                Step::failed(index, kind, ErrorCode::SurfaceUnsupported)
            }
            Action::Wait { .. } | Action::ListWindows => Step::ok(index, kind),
            Action::FocusWindow { window_id } => {
                if window_id == WINDOW_ID {
                    Step::ok(index, kind)
                } else {
                    Step::failed(index, kind, ErrorCode::ElementNotFound)
                }
            }
            Action::LaunchApp { app_id } => {
                if app_id == &self.app_id {
                    Step::ok(index, kind)
                } else {
                    Step::failed(index, kind, ErrorCode::AppNotGranted)
                }
            }
        }
    }
}

impl Backend for FixtureBackend {
    fn init(&mut self, _params: &InitParams) -> Result<InitResult, ProtocolError> {
        self.email.clear();
        self.submit_enabled = false;
        self.focused = None;
        self.selected_row = None;
        Ok(InitResult {
            protocol: protocol::PROTOCOL_VERSION,
            platform: "fixture".to_string(),
            capabilities: Capabilities {
                capture: false,
                synthetic_input: false,
                accessibility: true,
                per_window_capture: false,
            },
        })
    }

    fn space(&self) -> Option<ScreenSpace> {
        Some(self.space.clone())
    }

    fn observe(&mut self, params: &ObserveParams) -> Result<Snapshot, ProtocolError> {
        let surface = params
            .surface
            .clone()
            .unwrap_or_else(|| protocol::DEFAULT_SURFACE.to_string());
        if surface != protocol::DEFAULT_SURFACE {
            return Err(ProtocolError::new(
                ErrorCode::SurfaceUnsupported,
                format!(
                    "the fixture only has the {:?} surface, not {surface:?}",
                    protocol::DEFAULT_SURFACE
                ),
            ));
        }
        let rendered = self.rendered();
        let focused_element_id = rendered
            .elements
            .values()
            .find(|element| element.focused == Some(true))
            .map(|element| element.id.clone());
        Ok(Snapshot {
            surface,
            space: self.space.clone(),
            app: Some(AppRef {
                id: self.app_id.clone(),
                name: self.app_name.clone(),
                bundle_path: None,
            }),
            window: Some(WindowRef {
                id: WINDOW_ID.to_string(),
                title: WINDOW_TITLE.to_string(),
                frame: self.window_frame(),
                focused: true,
            }),
            focused_element_id,
            ax: rendered.text,
            truncated: rendered.stats.truncated(),
            unchanged: None,
            images: Vec::new(),
            apps: vec![AppInfo {
                id: self.app_id.clone(),
                name: self.app_name.clone(),
                pid: Some(4242),
            }],
            cursor: Cursor::default(),
        })
    }

    fn perform(&mut self, params: &PerformParams) -> Result<PerformReport, ProtocolError> {
        if params.actions.is_empty() {
            return Err(ProtocolError::invalid_request("no actions to perform"));
        }
        let mut executed = Vec::with_capacity(params.actions.len());
        let mut hint: Option<String> = None;
        for (index, action) in params.actions.iter().enumerate() {
            let step = self.apply(index, action);
            if hint.is_none() {
                hint.clone_from(&step.hint);
            }
            executed.push(step.outcome);
        }
        // Every call ends with one fresh observation (§ 2.3 rule 1).
        let snapshot = self.observe(&ObserveParams::default())?;
        Ok(PerformReport {
            executed,
            snapshot,
            hint,
        })
    }

    fn stop(&mut self, _params: &StopParams) -> Result<StopResult, ProtocolError> {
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

/// One action's outcome plus the deterministic hint the model should read next.
struct Step {
    outcome: ActionOutcome,
    hint: Option<String>,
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

    fn with_hint(mut self, hint: String) -> Self {
        self.hint = Some(hint);
        self
    }
}

fn describe_confirmation(class: ConfirmationClass, element: &AxElement, enabled: bool) -> String {
    let name = element.name.as_deref().unwrap_or("unnamed element");
    let class = class.as_str();
    if enabled {
        format!("{name:?} is a {class} action; ask the user to confirm before pressing it")
    } else {
        format!("{name:?} is a {class} action and is still disabled; ask the user to confirm")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::MouseButton;

    fn id_of(ax: &str, needle: &str) -> String {
        ax.lines()
            .find(|line| line.contains(needle))
            .and_then(|line| line.split_whitespace().next())
            .expect("element id")
            .to_string()
    }

    fn observe(backend: &mut FixtureBackend) -> Snapshot {
        backend
            .observe(&ObserveParams::default())
            .expect("observation")
    }

    fn perform(backend: &mut FixtureBackend, actions: Vec<Action>) -> PerformReport {
        backend
            .perform(&PerformParams {
                snapshot_id: "the-backend-does-not-check-ids".to_string(),
                actions,
                grant: None,
            })
            .expect("perform")
    }

    #[test]
    fn init_reports_the_fixture_capabilities() {
        let mut backend = FixtureBackend::new();
        let init = backend.init(&InitParams::default()).expect("init");
        assert_eq!(init.platform, "fixture");
        assert_eq!(init.protocol, 1);
        assert!(init.capabilities.accessibility);
        assert!(!init.capabilities.capture);
        assert!(!init.capabilities.synthetic_input);
        assert!(!init.capabilities.per_window_capture);
    }

    #[test]
    fn observations_are_stable_and_redact_the_secret() {
        let mut backend = FixtureBackend::new();
        let first = observe(&mut backend);
        let second = observe(&mut backend);
        assert_eq!(first.space.space_id, SPACE_ID);
        assert_eq!(first.ax, second.ax);
        assert!(first.ax.contains("AXButton \"Submit\""));
        assert!(first.ax.contains("disabled"));
        assert!(first.ax.contains("subrole=AXSecureTextField"));
        assert!(!first.ax.contains(SECRET));
        assert_eq!(first.app.as_ref().map(|app| app.id.as_str()), Some(APP_ID));
        assert_eq!(first.apps.len(), 1);
        assert!(first.truncated.is_none());
        // 60 rows collapse to 40 plus a marker.
        assert!(first.ax.contains("…(+20 more)"));
        assert_eq!(
            first
                .ax
                .lines()
                .filter(|line| line.contains("AXRow"))
                .count(),
            40
        );
    }

    #[test]
    fn set_value_fills_the_field_and_enables_submit() {
        let mut backend = FixtureBackend::new();
        let observed = observe(&mut backend);
        let email = id_of(&observed.ax, "AXTextField \"Email\"");
        let report = perform(
            &mut backend,
            vec![Action::SetValue {
                element_id: email,
                text: "a@b.c".to_string(),
            }],
        );
        assert_eq!(report.executed[0].outcome, Outcome::Ok);
        assert_eq!(backend.email(), "a@b.c");
        assert!(backend.submit_enabled());
        assert!(report.snapshot.ax.contains("value=\"a@b.c\""));
        assert!(!report.snapshot.ax.contains("disabled"));
    }

    #[test]
    fn pressing_submit_reports_confirmation_required() {
        let mut backend = FixtureBackend::new();
        let observed = observe(&mut backend);
        let submit = id_of(&observed.ax, "AXButton \"Submit\"");
        let report = perform(
            &mut backend,
            vec![Action::PressElement { element_id: submit }],
        );
        assert_eq!(report.executed[0].outcome, Outcome::Failed);
        assert_eq!(
            report.executed[0].error.as_deref(),
            Some("COMPUTER_CONFIRMATION_REQUIRED")
        );
        let hint = report.hint.unwrap_or_default();
        assert!(hint.contains("confirm"));
        assert!(hint.contains("disabled"));
    }

    #[test]
    fn secure_fields_and_unknown_ids_are_typed_failures() {
        let mut backend = FixtureBackend::new();
        let observed = observe(&mut backend);
        let password = id_of(&observed.ax, "AXTextField subrole=AXSecureTextField");
        let report = perform(
            &mut backend,
            vec![
                Action::SetValue {
                    element_id: password,
                    text: "hunter2".to_string(),
                },
                Action::PressElement {
                    element_id: "e9999".to_string(),
                },
            ],
        );
        assert_eq!(
            report.executed[0].error.as_deref(),
            Some("COMPUTER_SECURE_FIELD")
        );
        assert_eq!(
            report.executed[1].error.as_deref(),
            Some("COMPUTER_ELEMENT_NOT_FOUND")
        );
        assert!(report.snapshot.ax.contains("subrole=AXSecureTextField"));
        assert!(!report.snapshot.ax.contains("hunter2"));
    }

    #[test]
    fn synthetic_input_is_reported_unsupported_not_silently_dropped() {
        let mut backend = FixtureBackend::new();
        let observed = observe(&mut backend);
        let password = id_of(&observed.ax, "AXTextField subrole=AXSecureTextField");
        // Focusing the password field makes `type` a secure-field refusal, which
        // outranks the missing synthetic input.
        let focused = perform(
            &mut backend,
            vec![Action::FocusElement {
                element_id: password,
            }],
        );
        assert_eq!(focused.executed[0].outcome, Outcome::Ok);
        assert!(focused.snapshot.focused_element_id.is_some());

        let report = perform(
            &mut backend,
            vec![
                Action::Type {
                    text: "hunter2".to_string(),
                },
                Action::Screenshot,
            ],
        );
        assert_eq!(
            report.executed[0].error.as_deref(),
            Some("COMPUTER_SECURE_FIELD")
        );
        assert_eq!(
            report.executed[1].error.as_deref(),
            Some("COMPUTER_SURFACE_UNSUPPORTED")
        );
    }

    #[test]
    fn select_row_marks_the_row_and_unknown_rows_fail() {
        let mut backend = FixtureBackend::new();
        let observed = observe(&mut backend);
        let row = id_of(&observed.ax, "AXRow \"Row 1\"");
        let report = perform(&mut backend, vec![Action::SelectRow { element_id: row }]);
        assert_eq!(report.executed[0].outcome, Outcome::Ok);
        assert_eq!(backend.selected_row(), Some("e7"));

        let missing = perform(
            &mut backend,
            vec![Action::SelectRow {
                element_id: "e9999".to_string(),
            }],
        );
        assert_eq!(
            missing.executed[0].error.as_deref(),
            Some("COMPUTER_ELEMENT_NOT_FOUND")
        );
    }

    #[test]
    fn out_of_grid_clicks_are_rejected_by_the_coordinate_contract() {
        let mut backend = FixtureBackend::new();
        let report = perform(
            &mut backend,
            vec![Action::Click {
                x: f64::from(GRID_WIDTH) + 1.0,
                y: 10.0,
                button: MouseButton::Left,
                keys: Vec::new(),
                count: None,
            }],
        );
        assert_eq!(
            report.executed[0].error.as_deref(),
            Some("COMPUTER_COORDINATE_OUT_OF_RANGE")
        );

        let in_grid = perform(
            &mut backend,
            vec![Action::Click {
                x: 10.0,
                y: 10.0,
                button: MouseButton::Left,
                keys: Vec::new(),
                count: None,
            }],
        );
        assert_eq!(
            in_grid.executed[0].error.as_deref(),
            Some("COMPUTER_SURFACE_UNSUPPORTED")
        );
    }

    #[test]
    fn window_and_app_actions_match_the_fixture_identity() {
        let mut backend = FixtureBackend::new();
        let report = perform(
            &mut backend,
            vec![
                Action::ListWindows,
                Action::FocusWindow {
                    window_id: WINDOW_ID.to_string(),
                },
                Action::FocusWindow {
                    window_id: "w9".to_string(),
                },
                Action::LaunchApp {
                    app_id: APP_ID.to_string(),
                },
            ],
        );
        assert_eq!(report.executed[0].outcome, Outcome::Ok);
        assert_eq!(report.executed[1].outcome, Outcome::Ok);
        assert_eq!(
            report.executed[2].error.as_deref(),
            Some("COMPUTER_ELEMENT_NOT_FOUND")
        );
        assert_eq!(report.executed[3].outcome, Outcome::Ok);

        let other_app = perform(
            &mut backend,
            vec![Action::LaunchApp {
                app_id: "com.apple.Safari".to_string(),
            }],
        );
        assert_eq!(
            other_app.executed[0].error.as_deref(),
            Some("COMPUTER_APP_NOT_GRANTED")
        );
    }

    #[test]
    fn unsupported_surfaces_and_empty_batches_are_refused() {
        let mut backend = FixtureBackend::new();
        let error = backend
            .observe(&ObserveParams {
                surface: Some("desktop".to_string()),
                ..ObserveParams::default()
            })
            .expect_err("desktop surface");
        assert_eq!(error.code, ErrorCode::SurfaceUnsupported);

        let error = backend
            .perform(&PerformParams::default())
            .expect_err("empty batch");
        assert_eq!(error.code, ErrorCode::InvalidRequest);
    }

    #[test]
    fn stop_releases_held_input() {
        let mut backend = FixtureBackend::new();
        let stopped = backend.stop(&StopParams::default()).expect("stop");
        assert_eq!(stopped.released, vec!["keys", "buttons", "drag"]);
        assert_eq!(backend.focused, None);
    }

    #[test]
    fn the_fixture_can_impersonate_a_sensitive_app() {
        let backend = FixtureBackend::with_app("com.apple.Terminal", "Terminal");
        assert_eq!(backend.app_id(), "com.apple.Terminal");
        assert_eq!(FixtureBackend::default().app_id(), APP_ID);
    }
}
