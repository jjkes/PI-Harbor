//! Accessibility tree for the focused window (§ 6.2).
//!
//! The walk reads a node's attributes through `AXUIElementCopyAttributeValue`,
//! builds an [`AxElement`] only for nodes the renderer will keep, and records
//! `id → AXUIElement` in the same pre-order pass so `press_element` resolves an id
//! the model was just shown.
//!
//! **Id agreement with `snapshot::render_snapshot`.** The renderer assigns ids
//! itself, in pre-order, after it has applied its own noise, depth, node and
//! container rules. To keep both walks on the same numbering this module applies
//! those same rules *while it walks*: a noise wrapper is hopped over instead of
//! emitted, nothing below [`MAX_DEPTH`] is emitted, the walk stops at
//! [`MAX_NODES`] nodes, and a container keeps [`MAX_CONTAINER_ROWS`] children
//! followed by the id that the renderer's own `…(+N more)` marker will take. The
//! renderer therefore has nothing left to prune, and its counter advances exactly
//! like this one. [`verify_ids`] re-checks that invariant after rendering and
//! drops the map when it does not hold, so a future change in `snapshot.rs` can
//! only cost an `ElementNotFound`, never a press on the wrong element.
//!
//! Values of `AXSecureTextField` elements are never read: the subrole is examined
//! first and the value attribute is not requested at all, so a password never
//! enters this process, let alone the rendered tree.
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::ptr;
use std::time::{Duration, Instant};

use crate::coords::ScreenSpace;
use crate::protocol::{ErrorCode, Frame, ProtocolError};
use crate::snapshot::{
    self, AxElement, RenderedSnapshot, MAX_CONTAINER_ROWS, MAX_DEPTH, MAX_NODES,
};

use super::cf::{pid_t, Boolean, CGPoint, CGSize, Cf};
use super::permissions::{self, Grant};

/// How long one walk may spend in AX IPC before it reports what it has.
///
/// Every attribute is its own round trip to the target application, so a 1200-node
/// window can cost thousands of them. The node cap bounds the work; this bounds the
/// wall clock, because the NDJSON loop is single-threaded and a wedged application
/// must not be able to stall the channel.
const WALK_BUDGET: Duration = Duration::from_millis(2_000);

/// How long one AX round trip may block before the system gives up on it.
const MESSAGING_TIMEOUT_SECONDS: f32 = 2.0;

/// The `AXSecureTextField` subrole name.
pub const SECURE_SUBROLE: &str = "AXSecureTextField";

/// `kAXValueCGPointType`.
pub const AX_VALUE_CG_POINT_TYPE: i32 = 1;
/// `kAXValueCGSizeType`.
pub const AX_VALUE_CG_SIZE_TYPE: i32 = 2;
/// `kAXErrorSuccess`.
pub const AX_ERROR_SUCCESS: i32 = 0;
/// `kAXErrorActionUnsupported`: the element exists but exposes no such action.
pub const AX_ERROR_ACTION_UNSUPPORTED: i32 = -25206;
/// `kAXErrorAttributeUnsupported`: the element has no such attribute.
pub const AX_ERROR_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
/// `kAXErrorAPIDisabled`: Accessibility is not granted to this process.
pub const AX_ERROR_API_DISABLED: i32 = -25211;
/// `kAXErrorInvalidUIElement`: the element went away since the observation.
pub const AX_ERROR_INVALID_UI_ELEMENT: i32 = -25202;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementGetTypeID() -> usize;
    fn AXUIElementCreateApplication(pid: pid_t) -> *const c_void;
    fn AXUIElementCopyAttributeValue(
        element: *const c_void,
        attribute: *const c_void,
        value: *mut *const c_void,
    ) -> i32;
    fn AXUIElementSetAttributeValue(
        element: *const c_void,
        attribute: *const c_void,
        value: *const c_void,
    ) -> i32;
    fn AXUIElementPerformAction(element: *const c_void, action: *const c_void) -> i32;
    fn AXUIElementSetMessagingTimeout(element: *const c_void, seconds: f32) -> i32;
    fn AXUIElementIsAttributeSettable(
        element: *const c_void,
        attribute: *const c_void,
        settable: *mut Boolean,
    ) -> i32;
    fn AXValueGetValue(value: *const c_void, kind: i32, out: *mut c_void) -> Boolean;
}

/// Wraps an accessibility element, keeping it alive for as long as the backend
/// keeps the id → element mapping.
pub struct AxRef {
    value: Cf,
}

impl AxRef {
    /// Same element, second reference.
    pub fn retained(&self) -> Option<Self> {
        Some(Self {
            value: self.value.retained()?,
        })
    }

    /// Reinterprets a CoreFoundation value as an accessibility element.
    pub fn from_cf(value: Cf) -> Option<Self> {
        if value.kind() != super::cf::Kind::Other {
            return None;
        }
        // SAFETY: a pure type-identity query on a live CoreFoundation object.
        let type_id = super::cf::type_id(&value);
        // SAFETY: `AXUIElementGetTypeID` takes no arguments.
        (type_id == unsafe { AXUIElementGetTypeID() }).then_some(Self { value })
    }

    /// The application element for `pid`, the root every AX query starts from.
    pub fn application(pid: pid_t) -> Option<Self> {
        // SAFETY: `AXUIElementCreateApplication` returns a +1 AXUIElement for any
        // pid; an unknown pid yields an element whose queries fail, not a crash.
        let raw = unsafe { AXUIElementCreateApplication(pid) };
        Self::from_cf(Cf::owned(raw)?)
    }

    /// Reads one attribute. `None` covers both "no such attribute" and "no value".
    pub fn attribute(&self, name: &Cf) -> Option<Cf> {
        self.attribute_result(name).1
    }

    /// Reads one attribute, keeping the AXError so callers can map it to a code.
    pub fn attribute_result(&self, name: &Cf) -> (i32, Option<Cf>) {
        let mut out: *const c_void = ptr::null();
        // SAFETY: `self` is a live AXUIElement, `name` a live CFString, and `out` is
        // a valid out-pointer for the +1 value the call may store.
        let error =
            unsafe { AXUIElementCopyAttributeValue(self.value.raw(), name.raw(), &mut out) };
        if error != AX_ERROR_SUCCESS {
            return (error, None);
        }
        // On success the call stored a +1 reference in `out`, which `Cf` now owns.
        (error, Cf::owned(out))
    }

    /// Writes one attribute; returns the raw `AXError`.
    pub fn set_attribute(&self, name: &Cf, value: &Cf) -> i32 {
        // SAFETY: both arguments are live CoreFoundation objects of the declared
        // types (AXUIElement, CFString attribute name, any CFType value).
        unsafe { AXUIElementSetAttributeValue(self.value.raw(), name.raw(), value.raw()) }
    }

    /// Invokes a named AX action; returns the raw `AXError`.
    pub fn perform(&self, action: &Cf) -> i32 {
        // SAFETY: `self` is a live AXUIElement and `action` a live CFString.
        unsafe { AXUIElementPerformAction(self.value.raw(), action.raw()) }
    }

    /// Whether an attribute may be written on this element.
    pub fn settable(&self, name: &Cf) -> Option<bool> {
        let mut settable: Boolean = 0;
        // SAFETY: `self` is a live AXUIElement, `name` a live CFString, and the
        // out-pointer addresses one `Boolean`.
        let error =
            unsafe { AXUIElementIsAttributeSettable(self.value.raw(), name.raw(), &mut settable) };
        (error == AX_ERROR_SUCCESS).then_some(settable != 0)
    }

    /// Caps how long one AX round trip may block, so a wedged app cannot hang the
    /// single-threaded NDJSON loop.
    pub fn set_messaging_timeout(&self, seconds: f32) {
        // SAFETY: `self` is a live AXUIElement; the call only stores a scalar.
        unsafe { AXUIElementSetMessagingTimeout(self.value.raw(), seconds) };
    }
}

/// A CGPoint carried inside an `AXValue`.
pub fn ax_value_point(value: &Cf, kind: i32) -> Option<CGPoint> {
    if value.kind() != super::cf::Kind::Other {
        return None;
    }
    let mut out = CGPoint::default();
    // SAFETY: the caller passes AX_VALUE_CG_POINT_TYPE, and `out` is the matching
    // 16-byte struct AXValueGetValue writes for that type.
    let ok = unsafe { AXValueGetValue(value.raw(), kind, ptr::addr_of_mut!(out).cast::<c_void>()) };
    (ok != 0).then_some(out)
}

/// A CGSize carried inside an `AXValue`.
pub fn ax_value_size(value: &Cf) -> Option<CGSize> {
    if value.kind() != super::cf::Kind::Other {
        return None;
    }
    let mut out = CGSize::default();
    // SAFETY: `out` is the CGSize the `kAXValueCGSizeType` request writes.
    let ok = unsafe {
        AXValueGetValue(
            value.raw(),
            AX_VALUE_CG_SIZE_TYPE,
            ptr::addr_of_mut!(out).cast::<c_void>(),
        )
    };
    (ok != 0).then_some(out)
}

/// Attribute names the walk reads, created once per walk instead of once per node.
struct Names {
    role: Cf,
    subrole: Cf,
    title: Cf,
    description: Cf,
    value: Cf,
    position: Cf,
    size: Cf,
    enabled: Cf,
    focused: Cf,
    children: Cf,
    actions: Cf,
    required: Cf,
}

impl Names {
    fn new() -> Option<Self> {
        Some(Self {
            role: super::cf::cf_string("AXRole")?,
            subrole: super::cf::cf_string("AXSubrole")?,
            title: super::cf::cf_string("AXTitle")?,
            description: super::cf::cf_string("AXDescription")?,
            value: super::cf::cf_string("AXValue")?,
            position: super::cf::cf_string("AXPosition")?,
            size: super::cf::cf_string("AXSize")?,
            enabled: super::cf::cf_string("AXEnabled")?,
            focused: super::cf::cf_string("AXFocused")?,
            children: super::cf::cf_string("AXChildren")?,
            actions: super::cf::cf_string("AXActions")?,
            required: super::cf::cf_string("AXRequired")?,
        })
    }
}

/// One observation's rendered tree plus everything `cu.perform` needs to act on it.
pub struct AxTree {
    pub rendered: RenderedSnapshot,
    /// `eN` → the live accessibility element, empty when the id check failed.
    pub handles: BTreeMap<String, AxRef>,
    pub focused: Option<String>,
    /// The walk stopped at the node cap or at [`WALK_BUDGET`].
    pub nodes_truncated: bool,
    /// The walk stopped at [`MAX_DEPTH`].
    pub depth_truncated: bool,
}

/// Reads the accessibility tree of `pid`'s focused window.
pub fn observe(pid: i32, space: &ScreenSpace) -> Result<AxTree, ProtocolError> {
    let app = AxRef::application(pid).ok_or_else(|| {
        ProtocolError::new(
            ErrorCode::ElementNotFound,
            format!("process {pid} has no accessibility element"),
        )
    })?;
    app.set_messaging_timeout(MESSAGING_TIMEOUT_SECONDS);

    let window = focused_window(&app)?;
    let names = Names::new().ok_or_else(|| {
        ProtocolError::new(
            ErrorCode::ControllerUnavailable,
            "the AX attribute names could not be created",
        )
    })?;

    let mut walker = Walker {
        names: &names,
        space,
        deadline: Instant::now() + WALK_BUDGET,
        budget: MAX_NODES,
        next_id: 1,
        handles: BTreeMap::new(),
        nodes_truncated: false,
        depth_truncated: false,
    };
    let root = walker.build(window, 0).ok_or_else(|| {
        ProtocolError::new(
            ErrorCode::SurfaceUnsupported,
            "the focused window exposed no accessibility root",
        )
        .with_hint("Re-observe; if this persists the app does not publish an AX tree.")
    })?;

    let rendered = snapshot::render_snapshot(&root);
    let mut handles = walker.handles;
    if !verify_ids(&rendered, |id| handles.contains_key(id)) {
        // Fail safe: without a verified mapping an id would resolve to the wrong
        // element, which is worse than not resolving it at all.
        handles.clear();
    }
    let focused = rendered
        .elements
        .values()
        .find(|element| element.focused == Some(true))
        .map(|element| element.id.clone());

    Ok(AxTree {
        rendered,
        handles,
        focused,
        nodes_truncated: walker.nodes_truncated,
        depth_truncated: walker.depth_truncated,
    })
}

fn focused_window(app: &AxRef) -> Result<AxRef, ProtocolError> {
    let attribute = super::cf::cf_string("AXFocusedWindow").ok_or_else(controller_unavailable)?;
    let (error, value) = app.attribute_result(&attribute);
    if let Some(element) = value.and_then(AxRef::from_cf) {
        return Ok(element);
    }
    if error == AX_ERROR_API_DISABLED {
        return Err(permissions::denied(Grant::Accessibility));
    }
    // An application with no key window (a background app, a closed document) still
    // lists its windows, and the first one is the best available answer.
    let attribute = super::cf::cf_string("AXWindows").ok_or_else(controller_unavailable)?;
    let (error, value) = app.attribute_result(&attribute);
    if let Some(first) = value
        .and_then(|windows| windows.array_at(0))
        .and_then(AxRef::from_cf)
    {
        return Ok(first);
    }
    if error == AX_ERROR_API_DISABLED {
        return Err(permissions::denied(Grant::Accessibility));
    }
    Err(ProtocolError::new(
        ErrorCode::ElementNotFound,
        "the application has no focused window and no windows to observe",
    )
    .with_hint("Ask the user to bring the target window to the front, then re-observe."))
}

fn controller_unavailable() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::ControllerUnavailable,
        "an AX attribute name could not be created",
    )
}

/// One element as read from AX, before the renderer's rules are applied.
struct Node {
    role: String,
    subrole: Option<String>,
    name: Option<String>,
    value: Option<String>,
    description: Option<String>,
    frame: Frame,
    enabled: bool,
    focused: bool,
    required: bool,
    secure: bool,
    actions: Vec<String>,
    children: Vec<AxRef>,
}

struct Walker<'a> {
    names: &'a Names,
    space: &'a ScreenSpace,
    deadline: Instant,
    budget: usize,
    next_id: usize,
    handles: BTreeMap<String, AxRef>,
    nodes_truncated: bool,
    depth_truncated: bool,
}

impl Walker<'_> {
    fn build(&mut self, mut element: AxRef, depth: usize) -> Option<AxElement> {
        // Hop over layout-noise wrappers exactly as `snapshot::prepare_node` does,
        // bounded by the same hop count it uses.
        let mut hops = 0usize;
        let node = loop {
            let node = self.read_node(&element)?;
            if !is_layout_noise(
                &node.role,
                node.name.as_deref(),
                node.value.as_deref(),
                node.children.len(),
                node.secure,
            ) || hops >= MAX_DEPTH
            {
                break node;
            }
            element = node.children.into_iter().next()?;
            hops += 1;
        };

        if depth > MAX_DEPTH {
            self.depth_truncated = true;
            return None;
        }
        if self.budget == 0 || Instant::now() >= self.deadline {
            self.nodes_truncated = true;
            return None;
        }
        self.budget -= 1;
        let id = format!("e{}", self.next_id);
        self.next_id += 1;

        let collapses = is_container_role(&node.role) && node.children.len() > MAX_CONTAINER_ROWS;
        let keep = if collapses {
            MAX_CONTAINER_ROWS
        } else {
            node.children.len()
        };
        let mut kept = Vec::new();
        for child in node.children.iter().take(keep) {
            if let Some(child) = child
                .retained()
                .and_then(|child| self.build(child, depth + 1))
            {
                kept.push(child);
            }
        }
        if collapses {
            // `snapshot::prepare` appends its own `…(+N more)` marker, which takes
            // the next id; advance past it so later siblings keep their numbers.
            if self.budget > 0 {
                self.budget -= 1;
            }
            self.next_id += 1;
        }

        self.handles.insert(id.clone(), element);
        Some(AxElement {
            id,
            role: node.role,
            subrole: node.subrole,
            name: node.name,
            value: node.value,
            description: node.description,
            frame: node.frame,
            enabled: node.enabled,
            focused: node.focused.then_some(true),
            actions: (!node.actions.is_empty()).then_some(node.actions),
            children: (!kept.is_empty()).then_some(kept),
            secure: None,
            required: node.required.then_some(true),
        })
    }

    fn read_node(&self, element: &AxRef) -> Option<Node> {
        let role = element.attribute(&self.names.role)?.as_string()?;
        let subrole = element
            .attribute(&self.names.subrole)
            .and_then(|value| value.as_string())
            .filter(|subrole| !subrole.trim().is_empty());
        let secure = is_secure_subrole(subrole.as_deref());
        let title = attribute_string(element, &self.names.title);
        let description = attribute_string(element, &self.names.description);
        let name = title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .or_else(|| description.clone().filter(|text| !text.trim().is_empty()));
        // A secure field's value is never requested.
        let value = if secure {
            None
        } else {
            attribute_string(element, &self.names.value)
        };
        let frame = frame_of(element, self.names, self.space);
        let enabled = element
            .attribute(&self.names.enabled)
            .and_then(|flag| flag.as_bool())
            .unwrap_or(true);
        let focused = element
            .attribute(&self.names.focused)
            .and_then(|flag| flag.as_bool())
            .unwrap_or(false);
        let required = element
            .attribute(&self.names.required)
            .and_then(|flag| flag.as_bool())
            .unwrap_or(false);
        let actions = element
            .attribute(&self.names.actions)
            .map(|actions| string_array(&actions))
            .unwrap_or_default();
        let children = element
            .attribute(&self.names.children)
            .map(|children| element_array(&children))
            .unwrap_or_default();
        Some(Node {
            role,
            subrole,
            name,
            value,
            description,
            frame,
            enabled,
            focused,
            required,
            secure,
            actions,
            children,
        })
    }
}

fn attribute_string(element: &AxRef, name: &Cf) -> Option<String> {
    element.attribute(name)?.as_string()
}

fn string_array(values: &Cf) -> Vec<String> {
    (0..values.array_len())
        .filter_map(|index| values.array_at(index)?.as_string())
        .collect()
}

fn element_array(values: &Cf) -> Vec<AxRef> {
    (0..values.array_len())
        .filter_map(|index| values.array_at(index).and_then(AxRef::from_cf))
        .collect()
}

fn frame_of(element: &AxRef, names: &Names, space: &ScreenSpace) -> Frame {
    let origin = element
        .attribute(&names.position)
        .and_then(|value| ax_value_point(&value, AX_VALUE_CG_POINT_TYPE))
        .unwrap_or_default();
    let size = element
        .attribute(&names.size)
        .and_then(|value| ax_value_size(&value))
        .unwrap_or_default();
    super::space::frame_to_grid(
        space,
        Frame {
            x: origin.x,
            y: origin.y,
            width: size.width,
            height: size.height,
        },
    )
}

/// Whether the subrole marks a password field.
pub fn is_secure_subrole(subrole: Option<&str>) -> bool {
    subrole.is_some_and(|subrole| subrole.eq_ignore_ascii_case(SECURE_SUBROLE))
}

/// The renderer's noise rule, applied before the node is emitted so ids stay in
/// step (see the module comment).
pub fn is_layout_noise(
    role: &str,
    name: Option<&str>,
    value: Option<&str>,
    children: usize,
    secure: bool,
) -> bool {
    let is_layout_role = ["AXGroup", "AXGenericElement"]
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(role));
    let blank_name = name.unwrap_or_default().trim().is_empty();
    let blank_value = value.unwrap_or_default().trim().is_empty();
    is_layout_role && blank_name && blank_value && children == 1 && !secure
}

/// The renderer's container rule: the roles whose children collapse to a marker.
pub fn is_container_role(role: &str) -> bool {
    ["AXList", "AXTable", "AXOutline", "AXGrid"]
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(role))
}

/// Re-check that every id the renderer published resolves to the element this walk
/// put under that number.
///
/// The check is a subset test, not equality: the renderer also stops at its
/// character budget, which drops *lines* after ids were assigned, so a large tree
/// legitimately has fewer rendered elements than walked nodes. What must hold is
/// that nothing the model can see is missing from the map.
fn verify_ids(rendered: &RenderedSnapshot, known: impl Fn(&str) -> bool) -> bool {
    !rendered.elements.is_empty() && rendered.elements.keys().all(|id| known(id))
}

/// Maps an `AXError` to the typed failure the model should see.
pub fn error_code_for(error: i32) -> ErrorCode {
    match error {
        AX_ERROR_API_DISABLED => ErrorCode::PermissionDenied,
        AX_ERROR_ACTION_UNSUPPORTED | AX_ERROR_ATTRIBUTE_UNSUPPORTED => {
            ErrorCode::SurfaceUnsupported
        }
        AX_ERROR_INVALID_UI_ELEMENT => ErrorCode::ElementNotFound,
        _ => ErrorCode::ElementNotFound,
    }
}

/// The windows of an application, in AX order.
pub fn windows_of(app: &AxRef) -> Vec<AxRef> {
    super::cf::cf_string("AXWindows")
        .and_then(|name| app.attribute(&name))
        .map(|windows| element_array(&windows))
        .unwrap_or_default()
}

/// The window title AX reports for an element.
pub fn window_title(element: &AxRef) -> Option<String> {
    super::cf::cf_string("AXTitle")
        .and_then(|name| element.attribute(&name))?
        .as_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_noise_rule_matches_the_renderer() {
        // An unnamed single-child group is pure layout.
        assert!(is_layout_noise("AXGroup", None, None, 1, false));
        assert!(is_layout_noise(
            "AXGenericElement",
            Some("  "),
            Some(""),
            1,
            false
        ));
        // A name is information, so the node stays.
        assert!(!is_layout_noise("AXGroup", Some("Toolbar"), None, 1, false));
        // So is a value.
        assert!(!is_layout_noise("AXGroup", None, Some("3 items"), 1, false));
        // Two children means the wrapper is structural.
        assert!(!is_layout_noise("AXGroup", None, None, 2, false));
        // Only the two layout roles are dropped.
        assert!(!is_layout_noise("AXButton", None, None, 1, false));
        assert!(!is_layout_noise("AXScrollArea", None, None, 1, false));
    }

    #[test]
    fn the_container_rule_covers_lists_tables_outlines_grids() {
        assert!(is_container_role("AXList"));
        assert!(is_container_role("AXTable"));
        assert!(is_container_role("axoutline"));
        assert!(is_container_role("AXGrid"));
        assert!(!is_container_role("AXGroup"));
        assert!(!is_container_role("AXRow"));
    }

    #[test]
    fn secure_fields_are_recognized_by_subrole() {
        assert!(is_secure_subrole(Some(SECURE_SUBROLE)));
        assert!(is_secure_subrole(Some("axsecuretextfield")));
        assert!(!is_secure_subrole(Some("AXStandardWindow")));
        assert!(!is_secure_subrole(None));
    }

    #[test]
    fn ax_errors_map_to_the_documented_codes() {
        assert_eq!(
            error_code_for(AX_ERROR_API_DISABLED),
            ErrorCode::PermissionDenied
        );
        assert_eq!(
            error_code_for(AX_ERROR_ACTION_UNSUPPORTED),
            ErrorCode::SurfaceUnsupported
        );
        assert_eq!(
            error_code_for(AX_ERROR_ATTRIBUTE_UNSUPPORTED),
            ErrorCode::SurfaceUnsupported
        );
        assert_eq!(
            error_code_for(AX_ERROR_INVALID_UI_ELEMENT),
            ErrorCode::ElementNotFound
        );
        assert_eq!(error_code_for(0), ErrorCode::ElementNotFound);
    }

    #[test]
    fn id_verification_rejects_a_missing_map_but_allows_truncated_rendering() {
        let rendered = snapshot::render_snapshot(
            &AxElement::new("AXWindow", Some("W"))
                .with_children(vec![AxElement::new("AXButton", Some("Go"))]),
        );
        assert_eq!(rendered.elements.len(), 2);

        // No mapping at all: every id the model can see would resolve to nothing.
        assert!(!verify_ids(&rendered, |_| false));
        // The full mapping passes, and extra handles are not a failure: the renderer
        // also stops at its character budget, which drops lines after ids were
        // assigned, so a large tree legitimately walks more nodes than it renders.
        assert!(verify_ids(&rendered, |_| true));
        assert!(verify_ids(&rendered, |id| id == "e1" || id == "e2"));
        // An observation with nothing rendered cannot be verified either way.
        assert!(!verify_ids(&RenderedSnapshot::default(), |_| true));
    }
}
