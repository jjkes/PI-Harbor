//! Wire contract for the NDJSON channel between Electron Main and the native
//! controller (design § 11.2), with the action union (§ 7.2), the result shape
//! (§ 7.3) and the typed error codes (§ 13).
//!
//! Field names mirror `packages/shared/src/computer-use.ts` so one encoder
//! serves both processes. Everything in here is data: the controller validates
//! on entry and never treats a field as an instruction.
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::coords::{Point, ScreenSpace};
// The tree is owned by `snapshot` (§ 6.2), but it is part of the wire surface, so
// one module names every type a caller or a backend has to speak.
pub use crate::snapshot::AxElement;

/// Version of the contract this build speaks (§ 11.2).
pub const PROTOCOL_VERSION: u32 = 1;

pub const METHOD_INIT: &str = "cu.init";
pub const METHOD_OBSERVE: &str = "cu.observe";
pub const METHOD_PERFORM: &str = "cu.perform";
pub const METHOD_STOP: &str = "cu.stop";

/// Default `surface` for a call that does not name one (§ 5.4).
pub const DEFAULT_SURFACE: &str = "app";

/// Rectangle in the declared observation grid.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum MouseButton {
    #[default]
    #[serde(rename = "left")]
    Left,
    #[serde(rename = "right")]
    Right,
    #[serde(rename = "middle")]
    Middle,
    #[serde(rename = "back")]
    Back,
    #[serde(rename = "forward")]
    Forward,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScrollUnit {
    #[serde(rename = "line")]
    Line,
    #[serde(rename = "page")]
    Page,
}

/// Provider-neutral action grammar (§ 7.2). The tag is `type`, snake_case, so a
/// model emits the same names the tool description uses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Screenshot,
    Move {
        x: f64,
        y: f64,
    },
    Click {
        x: f64,
        y: f64,
        #[serde(default)]
        button: MouseButton,
        #[serde(default)]
        keys: Vec<String>,
        #[serde(default)]
        count: Option<u8>,
    },
    Drag {
        path: Vec<Point>,
    },
    Scroll {
        x: f64,
        y: f64,
        #[serde(default)]
        scroll_x: f64,
        #[serde(default)]
        scroll_y: f64,
        #[serde(default)]
        unit: Option<ScrollUnit>,
    },
    Type {
        text: String,
    },
    Keypress {
        keys: Vec<String>,
    },
    Wait {
        #[serde(default)]
        ms: Option<u64>,
    },
    PressElement {
        element_id: String,
    },
    SetValue {
        element_id: String,
        text: String,
    },
    FocusElement {
        element_id: String,
    },
    SelectRow {
        element_id: String,
    },
    ListWindows,
    FocusWindow {
        window_id: String,
    },
    LaunchApp {
        app_id: String,
    },
}

impl Action {
    /// Wire name of the variant, used in `executed[].type` (§ 7.3).
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Screenshot => "screenshot",
            Self::Move { .. } => "move",
            Self::Click { .. } => "click",
            Self::Drag { .. } => "drag",
            Self::Scroll { .. } => "scroll",
            Self::Type { .. } => "type",
            Self::Keypress { .. } => "keypress",
            Self::Wait { .. } => "wait",
            Self::PressElement { .. } => "press_element",
            Self::SetValue { .. } => "set_value",
            Self::FocusElement { .. } => "focus_element",
            Self::SelectRow { .. } => "select_row",
            Self::ListWindows => "list_windows",
            Self::FocusWindow { .. } => "focus_window",
            Self::LaunchApp { .. } => "launch_app",
        }
    }

    /// Text this action would send to the target, for the length and provenance
    /// checks in `policy`.
    pub fn typed_text(&self) -> Option<&str> {
        match self {
            Self::Type { text } | Self::SetValue { text, .. } => Some(text),
            _ => None,
        }
    }

    /// Grid coordinate this action aims at, when it aims at one.
    pub fn grid_target(&self) -> Option<Point> {
        match self {
            Self::Move { x, y } | Self::Scroll { x, y, .. } | Self::Click { x, y, .. } => {
                Some(Point { x: *x, y: *y })
            }
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Ok,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionOutcome {
    pub index: usize,
    #[serde(rename = "type")]
    pub action_type: String,
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// What the observation had to give up to stay inside its budget (§ 7.3).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Truncated {
    pub nodes: bool,
    pub chars: bool,
    /// Depth-cut subtrees; additive to § 7.3 so the model knows a level was
    /// dropped rather than never existing.
    #[serde(default, skip_serializing_if = "is_false")]
    pub depth: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppRef {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRef {
    pub id: String,
    pub title: String,
    pub frame: Frame,
    pub focused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub mime_type: String,
    pub data: String,
    pub path: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Cursor {
    pub x: f64,
    pub y: f64,
}

/// Observation payload of a result (§ 7.3).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub surface: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<AppRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<WindowRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused_element_id: Option<String>,
    pub ax: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<Truncated>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unchanged: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ImageRef>,
    #[serde(default)]
    pub cursor: Cursor,
}

/// `cu.perform` result (§ 7.3): a superset of the § 11.2 example, which showed
/// only `executed` and `handoff`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerResult {
    pub ok: bool,
    pub executed: Vec<ActionOutcome>,
    pub space: ScreenSpace,
    pub snapshot_id: String,
    pub observation: Observation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<Handoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub user_took_over: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_at: Option<i64>,
}

impl Handoff {
    /// No takeover happened: the value every result carries by default.
    pub fn idle() -> Self {
        Self::default()
    }
}

/// `cu.observe` result (§ 11.2), extended with the § 7.3 observation fields the
/// model needs in order to decide its next action.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveResult {
    pub snapshot_id: String,
    pub ax: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub space: ScreenSpace,
    #[serde(default)]
    pub apps: Vec<AppInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<Truncated>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused_element_id: Option<String>,
    #[serde(default)]
    pub cursor: Cursor,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Want {
    pub ax: bool,
    pub pixels: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InitParams {
    pub log_level: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ObserveParams {
    pub surface: Option<String>,
    pub window_id: Option<String>,
    pub space_id: Option<String>,
    pub want: Option<Want>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PerformParams {
    pub snapshot_id: String,
    pub actions: Vec<Action>,
    pub grant: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StopParams {
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopResult {
    pub released: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub capture: bool,
    pub synthetic_input: bool,
    pub accessibility: bool,
    pub per_window_capture: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitResult {
    pub protocol: u32,
    pub platform: String,
    pub capabilities: Capabilities,
}

/// Typed failures from § 13. The wire strings are part of the contract, so each
/// variant names its code instead of deriving it from the Rust name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ErrorCode {
    #[serde(rename = "COMPUTER_DISABLED")]
    Disabled,
    #[serde(rename = "COMPUTER_PERMISSION_DENIED")]
    PermissionDenied,
    #[serde(rename = "COMPUTER_APP_NOT_GRANTED")]
    AppNotGranted,
    #[serde(rename = "COMPUTER_SENSITIVE_APP")]
    SensitiveApp,
    #[serde(rename = "COMPUTER_TARGET_ELEVATED")]
    TargetElevated,
    #[serde(rename = "COMPUTER_SURFACE_UNSUPPORTED")]
    SurfaceUnsupported,
    #[serde(rename = "COMPUTER_STALE_OBSERVATION")]
    StaleObservation,
    #[serde(rename = "COMPUTER_COORDINATE_OUT_OF_RANGE")]
    CoordinateOutOfRange,
    #[serde(rename = "COMPUTER_ELEMENT_NOT_FOUND")]
    ElementNotFound,
    #[serde(rename = "COMPUTER_SECURE_FIELD")]
    SecureField,
    #[serde(rename = "COMPUTER_SUSPECTED_INJECTION")]
    SuspectedInjection,
    #[serde(rename = "COMPUTER_CONFIRMATION_REQUIRED")]
    ConfirmationRequired,
    #[serde(rename = "COMPUTER_HANDOFF")]
    Handoff,
    #[serde(rename = "COMPUTER_STEP_BUDGET_EXCEEDED")]
    StepBudgetExceeded,
    #[serde(rename = "COMPUTER_CONTROLLER_UNAVAILABLE")]
    ControllerUnavailable,
    #[serde(rename = "COMPUTER_SESSION_LOCKED")]
    SessionLocked,
    #[serde(rename = "COMPUTER_SECURE_INPUT_MODE")]
    SecureInputMode,
    // § 13 enumerates model-facing failures only. The NDJSON envelope (§ 11.2)
    // still has to answer a line it cannot read or a method it does not know,
    // so these two stay inside the `COMPUTER_*` namespace.
    #[serde(rename = "COMPUTER_INVALID_REQUEST")]
    InvalidRequest,
    #[serde(rename = "COMPUTER_UNKNOWN_METHOD")]
    UnknownMethod,
}

impl ErrorCode {
    /// The `COMPUTER_*` wire string.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "COMPUTER_DISABLED",
            Self::PermissionDenied => "COMPUTER_PERMISSION_DENIED",
            Self::AppNotGranted => "COMPUTER_APP_NOT_GRANTED",
            Self::SensitiveApp => "COMPUTER_SENSITIVE_APP",
            Self::TargetElevated => "COMPUTER_TARGET_ELEVATED",
            Self::SurfaceUnsupported => "COMPUTER_SURFACE_UNSUPPORTED",
            Self::StaleObservation => "COMPUTER_STALE_OBSERVATION",
            Self::CoordinateOutOfRange => "COMPUTER_COORDINATE_OUT_OF_RANGE",
            Self::ElementNotFound => "COMPUTER_ELEMENT_NOT_FOUND",
            Self::SecureField => "COMPUTER_SECURE_FIELD",
            Self::SuspectedInjection => "COMPUTER_SUSPECTED_INJECTION",
            Self::ConfirmationRequired => "COMPUTER_CONFIRMATION_REQUIRED",
            Self::Handoff => "COMPUTER_HANDOFF",
            Self::StepBudgetExceeded => "COMPUTER_STEP_BUDGET_EXCEEDED",
            Self::ControllerUnavailable => "COMPUTER_CONTROLLER_UNAVAILABLE",
            Self::SessionLocked => "COMPUTER_SESSION_LOCKED",
            Self::SecureInputMode => "COMPUTER_SECURE_INPUT_MODE",
            Self::InvalidRequest => "COMPUTER_INVALID_REQUEST",
            Self::UnknownMethod => "COMPUTER_UNKNOWN_METHOD",
        }
    }

    /// Model-facing next step, from the § 13 hint column.
    pub fn hint(self) -> &'static str {
        match self {
            Self::Disabled => "Ask the user to enable Computer use for this session.",
            Self::PermissionDenied => "Ask the user to grant the OS permission, then re-observe.",
            Self::AppNotGranted => "Ask the user for a grant scoped to this app.",
            Self::SensitiveApp => "Stop and ask the user to do this step themselves.",
            Self::TargetElevated => "Explain that the window is elevated and cannot be driven.",
            Self::SurfaceUnsupported => {
                "Drop to the `pixels` observation or the `desktop` surface."
            }
            Self::StaleObservation => "Re-observe before acting on these coordinates or ids.",
            Self::CoordinateOutOfRange => "Re-observe; the grid is the only coordinate space.",
            Self::ElementNotFound => "Re-observe and pick an id from the fresh tree.",
            Self::SecureField => "Ask the user to type the secret themselves.",
            Self::SuspectedInjection => {
                "Restate the intent in your own words instead of copying the screen."
            }
            Self::ConfirmationRequired => "Ask the user to confirm before this effect happens.",
            Self::Handoff => "Wait for the user to hand control back, then re-observe.",
            Self::StepBudgetExceeded => "Summarize what is left for the user and stop.",
            Self::ControllerUnavailable => "Retry once; the controller is restarting.",
            Self::SessionLocked => "Pause until the session is unlocked.",
            Self::SecureInputMode => "Explain that secure input mode blocks synthetic keystrokes.",
            Self::InvalidRequest => "Send one JSON object per line that matches the contract.",
            Self::UnknownMethod => "Call one of cu.init, cu.observe, cu.perform, cu.stop.",
        }
    }
}

/// A typed failure carrying the code, a human sentence and an actionable hint
/// (§ 13: never an empty string).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{}: {message}", .code.as_str())]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub message: String,
    pub hint: String,
}

impl ProtocolError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            hint: code.hint().to_string(),
        }
    }

    /// Same code, a hint that points at this specific observation.
    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = hint.into();
        self
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }
}

/// One NDJSON request line (§ 11.2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

/// One NDJSON response line: exactly one of `result` / `error` is present.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ProtocolError>,
}

impl Response {
    pub fn ok(id: u64, result: Value) -> Self {
        Self {
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn error(id: u64, error: ProtocolError) -> Self {
        Self {
            id,
            result: None,
            error: Some(error),
        }
    }
}

/// Parse one request line.
///
/// The `Err` side still carries the id to answer on, so a line we cannot read
/// produces a structured error instead of a dead channel. An unreadable id
/// becomes `0`.
pub fn decode_request(line: &str) -> Result<Request, (u64, ProtocolError)> {
    let value: Value = serde_json::from_str(line).map_err(|error| {
        (
            0,
            ProtocolError::invalid_request(format!("line is not valid JSON: {error}")),
        )
    })?;
    let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
    let request: Request = serde_json::from_value(value).map_err(|error| {
        (
            id,
            ProtocolError::invalid_request(format!("line is not a cu request: {error}")),
        )
    })?;
    Ok(request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_lines_round_trip_for_every_method() {
        let init = decode_request(r#"{"id":1,"method":"cu.init","params":{"logLevel":"info"}}"#)
            .expect("init line");
        assert_eq!(init.id, 1);
        assert_eq!(init.method, METHOD_INIT);
        let params: InitParams = serde_json::from_value(init.params).expect("init params");
        assert_eq!(params.log_level.as_deref(), Some("info"));

        let observe = decode_request(
            r#"{"id":2,"method":"cu.observe","params":{"surface":"app","windowId":"w1","spaceId":"s1","want":{"ax":true,"pixels":true}}}"#,
        )
        .expect("observe line");
        assert_eq!(observe.method, METHOD_OBSERVE);
        let params: ObserveParams = serde_json::from_value(observe.params).expect("observe params");
        assert_eq!(params.surface.as_deref(), Some("app"));
        assert_eq!(params.window_id.as_deref(), Some("w1"));
        assert!(params.want.expect("want").ax);

        let perform = decode_request(
            r#"{"id":3,"method":"cu.perform","params":{"snapshotId":"abc","actions":[{"type":"wait","ms":250}],"grant":"session"}}"#,
        )
        .expect("perform line");
        assert_eq!(perform.method, METHOD_PERFORM);
        let params: PerformParams = serde_json::from_value(perform.params).expect("perform params");
        assert_eq!(params.snapshot_id, "abc");
        assert_eq!(params.grant.as_deref(), Some("session"));
        assert_eq!(params.actions, vec![Action::Wait { ms: Some(250) }]);

        let stop = decode_request(r#"{"id":4,"method":"cu.stop","params":{"reason":"user"}}"#)
            .expect("stop line");
        assert_eq!(stop.method, METHOD_STOP);
        let params: StopParams = serde_json::from_value(stop.params).expect("stop params");
        assert_eq!(params.reason.as_deref(), Some("user"));
    }

    #[test]
    fn request_params_default_when_omitted() {
        let request = decode_request(r#"{"id":9,"method":"cu.stop"}"#).expect("minimal line");
        assert_eq!(request.params, Value::Null);
        let observe: ObserveParams = serde_json::from_str("{}").expect("empty observe");
        assert_eq!(observe, ObserveParams::default());
        let perform: PerformParams = serde_json::from_str("{}").expect("empty perform");
        assert!(perform.actions.is_empty());
    }

    #[test]
    fn action_union_round_trips_through_the_wire_tag() {
        let cases = [
            (r#"{"type":"screenshot"}"#, Action::Screenshot),
            (
                r#"{"type":"move","x":4,"y":5}"#,
                Action::Move { x: 4.0, y: 5.0 },
            ),
            (
                r#"{"type":"click","x":1,"y":2,"button":"right","keys":["CTRL"],"count":2}"#,
                Action::Click {
                    x: 1.0,
                    y: 2.0,
                    button: MouseButton::Right,
                    keys: vec!["CTRL".to_string()],
                    count: Some(2),
                },
            ),
            (
                r#"{"type":"drag","path":[{"x":0,"y":0},{"x":9,"y":9}]}"#,
                Action::Drag {
                    path: vec![Point { x: 0.0, y: 0.0 }, Point { x: 9.0, y: 9.0 }],
                },
            ),
            (
                r#"{"type":"scroll","x":1,"y":2,"scrollX":0,"scrollY":-3,"unit":"page"}"#,
                Action::Scroll {
                    x: 1.0,
                    y: 2.0,
                    scroll_x: 0.0,
                    scroll_y: -3.0,
                    unit: Some(ScrollUnit::Page),
                },
            ),
            (
                r#"{"type":"type","text":"hello"}"#,
                Action::Type {
                    text: "hello".to_string(),
                },
            ),
            (
                r#"{"type":"keypress","keys":["CTRL","C"]}"#,
                Action::Keypress {
                    keys: vec!["CTRL".to_string(), "C".to_string()],
                },
            ),
            (r#"{"type":"wait"}"#, Action::Wait { ms: None }),
            (
                r#"{"type":"press_element","elementId":"e9"}"#,
                Action::PressElement {
                    element_id: "e9".to_string(),
                },
            ),
            (
                r#"{"type":"set_value","elementId":"e7","text":"a@b.c"}"#,
                Action::SetValue {
                    element_id: "e7".to_string(),
                    text: "a@b.c".to_string(),
                },
            ),
            (
                r#"{"type":"focus_element","elementId":"e7"}"#,
                Action::FocusElement {
                    element_id: "e7".to_string(),
                },
            ),
            (
                r#"{"type":"select_row","elementId":"e8"}"#,
                Action::SelectRow {
                    element_id: "e8".to_string(),
                },
            ),
            (r#"{"type":"list_windows"}"#, Action::ListWindows),
            (
                r#"{"type":"focus_window","windowId":"w1"}"#,
                Action::FocusWindow {
                    window_id: "w1".to_string(),
                },
            ),
            (
                r#"{"type":"launch_app","appId":"com.example.Fixture"}"#,
                Action::LaunchApp {
                    app_id: "com.example.Fixture".to_string(),
                },
            ),
        ];
        for (line, expected) in cases {
            let action: Action = serde_json::from_str(line).expect("action parses");
            assert_eq!(action, expected, "{line}");
            let reencoded = serde_json::to_string(&action).expect("action encodes");
            let back: Action = serde_json::from_str(&reencoded).expect("action reparses");
            assert_eq!(back, expected, "{reencoded}");
        }
        let press = Action::PressElement {
            element_id: "e1".to_string(),
        };
        assert_eq!(press.kind(), "press_element");
        assert_eq!(press.typed_text(), None);
        assert_eq!(Action::ListWindows.kind(), "list_windows");
        assert_eq!(Action::Screenshot.grid_target(), None);
    }

    #[test]
    fn error_codes_use_the_documented_wire_strings() {
        let cases = [
            (ErrorCode::Disabled, "COMPUTER_DISABLED"),
            (ErrorCode::PermissionDenied, "COMPUTER_PERMISSION_DENIED"),
            (ErrorCode::AppNotGranted, "COMPUTER_APP_NOT_GRANTED"),
            (ErrorCode::SensitiveApp, "COMPUTER_SENSITIVE_APP"),
            (ErrorCode::TargetElevated, "COMPUTER_TARGET_ELEVATED"),
            (
                ErrorCode::SurfaceUnsupported,
                "COMPUTER_SURFACE_UNSUPPORTED",
            ),
            (ErrorCode::StaleObservation, "COMPUTER_STALE_OBSERVATION"),
            (
                ErrorCode::CoordinateOutOfRange,
                "COMPUTER_COORDINATE_OUT_OF_RANGE",
            ),
            (ErrorCode::ElementNotFound, "COMPUTER_ELEMENT_NOT_FOUND"),
            (ErrorCode::SecureField, "COMPUTER_SECURE_FIELD"),
            (
                ErrorCode::SuspectedInjection,
                "COMPUTER_SUSPECTED_INJECTION",
            ),
            (
                ErrorCode::ConfirmationRequired,
                "COMPUTER_CONFIRMATION_REQUIRED",
            ),
            (ErrorCode::Handoff, "COMPUTER_HANDOFF"),
            (
                ErrorCode::StepBudgetExceeded,
                "COMPUTER_STEP_BUDGET_EXCEEDED",
            ),
            (
                ErrorCode::ControllerUnavailable,
                "COMPUTER_CONTROLLER_UNAVAILABLE",
            ),
            (ErrorCode::SessionLocked, "COMPUTER_SESSION_LOCKED"),
            (ErrorCode::SecureInputMode, "COMPUTER_SECURE_INPUT_MODE"),
            (ErrorCode::InvalidRequest, "COMPUTER_INVALID_REQUEST"),
            (ErrorCode::UnknownMethod, "COMPUTER_UNKNOWN_METHOD"),
        ];
        for (code, wire) in cases {
            assert_eq!(code.as_str(), wire);
            assert_eq!(
                serde_json::to_string(&code).unwrap_or_default(),
                format!("\"{wire}\"")
            );
            assert!(!code.hint().is_empty());
        }
        let decoded: ErrorCode =
            serde_json::from_str("\"COMPUTER_SECURE_FIELD\"").expect("secure field code");
        assert_eq!(decoded, ErrorCode::SecureField);
        assert_eq!(
            ProtocolError::new(ErrorCode::Handoff, "user took over").to_string(),
            "COMPUTER_HANDOFF: user took over"
        );
    }

    #[test]
    fn responses_carry_exactly_one_payload() {
        let ok = Response::ok(7, serde_json::json!({ "protocol": 1 }));
        let encoded = serde_json::to_value(&ok).expect("encode");
        assert!(encoded.get("result").is_some());
        assert!(encoded.get("error").is_none());

        let failed = Response::error(
            7,
            ProtocolError::new(ErrorCode::SecureField, "secure field"),
        );
        let encoded = serde_json::to_value(&failed).expect("encode");
        assert!(encoded.get("result").is_none());
        let error = encoded.get("error").expect("error object");
        assert_eq!(
            error.get("code").and_then(Value::as_str),
            Some("COMPUTER_SECURE_FIELD")
        );
        assert!(!error
            .get("hint")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .is_empty());
    }

    #[test]
    fn unreadable_lines_keep_the_id_when_one_is_present() {
        let (id, error) = decode_request("{oops").expect_err("malformed line");
        assert_eq!(id, 0);
        assert_eq!(error.code, ErrorCode::InvalidRequest);

        let (id, error) = decode_request(r#"{"id":12,"method":42}"#).expect_err("bad method type");
        assert_eq!(id, 12);
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert!(!error.message.is_empty());
    }

    #[test]
    fn contract_constants_are_pinned() {
        assert_eq!(PROTOCOL_VERSION, 1);
        assert_eq!(DEFAULT_SURFACE, "app");
        assert_eq!(MouseButton::default(), MouseButton::Left);
        assert!(!Handoff::idle().user_took_over);
    }
}
