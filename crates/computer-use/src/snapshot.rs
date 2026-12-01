//! Accessibility-tree bounding and rendering (design § 6.2).
//!
//! The rendered tree, not a screenshot, is what a text-only model acts on, so it
//! is bounded by construction: node, depth and character caps, list collapsing,
//! layout-noise removal, and secure values that are never read into the text.
//!
//! Rendering is one compact line per element:
//!
//! ```text
//! e7 AXTextField "Email" (40,120 300x28) value="a@b.c" focus
//! e9 AXButton "Continue" (40,200 120x32) press disabled
//! ```
//!
//! Field order is id, role, subrole, name, frame, actions, value, then the state
//! markers `focus`, `disabled`, `required`, `secure`. The § 6.2 illustration pads
//! columns for readability; we use single spaces so the character budget buys
//! content instead of whitespace.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::protocol::{Frame, Truncated};

/// Node cap per observation (§ 6.2).
pub const MAX_NODES: usize = 1200;
/// Depth cap per observation (§ 6.2).
pub const MAX_DEPTH: usize = 12;
/// Rendered characters per observation (§ 6.2).
pub const MAX_CHARS: usize = 24_000;
/// Rows kept in a list/grid container before collapsing the rest (§ 6.2).
pub const MAX_CONTAINER_ROWS: usize = 40;
/// A single value is truncated this early so one text field cannot eat the
/// character budget (§ 6.2: `value` is truncated).
pub const MAX_VALUE_CHARS: usize = 240;

const INDENT: &str = "  ";
const LAYOUT_ROLES: [&str; 2] = ["AXGroup", "AXGenericElement"];
const CONTAINER_ROLES: [&str; 4] = ["AXList", "AXTable", "AXOutline", "AXGrid"];
const SECURE_SUBROLE: &str = "AXSecureTextField";

fn default_true() -> bool {
    true
}

/// One node of the accessibility tree (§ 6.2), addressed by an id that is stable
/// within a single snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AxElement {
    #[serde(default)]
    pub id: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subrole: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub frame: Frame,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<AxElement>>,
    /// Set by backends that report a password flag rather than a subrole (UIA
    /// `IsPassword`, browser `secure`). Additive to § 6.2.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secure: Option<bool>,
    /// macOS `AXRequired`. Additive to § 6.2 so the marker can be rendered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

impl AxElement {
    pub fn new(role: &str, name: Option<&str>) -> Self {
        Self {
            id: String::new(),
            role: role.to_string(),
            subrole: None,
            name: name.map(str::to_string),
            value: None,
            description: None,
            frame: Frame::default(),
            enabled: true,
            focused: None,
            actions: None,
            children: None,
            secure: None,
            required: None,
        }
    }

    pub fn with_frame(mut self, frame: Frame) -> Self {
        self.frame = frame;
        self
    }

    pub fn with_value(mut self, value: &str) -> Self {
        self.value = Some(value.to_string());
        self
    }

    pub fn with_actions(mut self, actions: &[&str]) -> Self {
        self.actions = Some(actions.iter().map(|action| (*action).to_string()).collect());
        self
    }

    pub fn with_children(mut self, children: Vec<Self>) -> Self {
        self.children = Some(children);
        self
    }

    pub fn focused(mut self) -> Self {
        self.focused = Some(true);
        self
    }

    pub fn disabled(mut self) -> Self {
        self.enabled = false;
        self
    }

    pub fn required(mut self) -> Self {
        self.required = Some(true);
        self
    }

    pub fn secure(mut self) -> Self {
        self.secure = Some(true);
        self
    }

    fn children_slice(&self) -> &[Self] {
        self.children.as_deref().unwrap_or_default()
    }
}

/// What a rendering had to leave out, for the observation's `truncated` field.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SnapshotStats {
    /// Nodes retained after the node, depth and noise rules.
    pub nodes: usize,
    /// Lines actually emitted.
    pub rendered: usize,
    /// Characters emitted, including line breaks.
    pub chars: usize,
    pub truncated_nodes: bool,
    pub truncated_chars: bool,
    pub truncated_depth: bool,
    /// Rows collapsed into an `…(+N more)` marker.
    pub collapsed_rows: usize,
    /// Single-child layout wrappers removed.
    pub dropped_noise: usize,
}

impl SnapshotStats {
    /// `None` when the observation fits, so the wire stays quiet.
    pub fn truncated(&self) -> Option<Truncated> {
        if !self.truncated_nodes && !self.truncated_chars && !self.truncated_depth {
            return None;
        }
        Some(Truncated {
            nodes: self.truncated_nodes,
            chars: self.truncated_chars,
            depth: self.truncated_depth,
        })
    }
}

/// A rendered observation: the text the model reads plus the elements its ids
/// refer to.
#[derive(Debug, Clone, Default)]
pub struct RenderedSnapshot {
    pub text: String,
    pub stats: SnapshotStats,
    pub elements: BTreeMap<String, AxElement>,
}

/// Whether this element's value must never be read into the observation.
///
/// macOS puts password fields in the `AXSecureTextField` subrole; other platforms
/// report a flag, which `secure` carries.
pub fn is_secure_field(element: &AxElement) -> bool {
    if element.secure == Some(true) {
        return true;
    }
    if element
        .subrole
        .as_deref()
        .is_some_and(|subrole| subrole.eq_ignore_ascii_case(SECURE_SUBROLE))
    {
        return true;
    }
    element.role.eq_ignore_ascii_case(SECURE_SUBROLE)
}

/// Render `root` inside the § 6.2 budget, assigning `e1, e2, …` in pre-order.
pub fn render_tree(root: &AxElement) -> (String, SnapshotStats) {
    let rendered = render_snapshot(root);
    (rendered.text, rendered.stats)
}

/// Same rendering as [`render_tree`], plus the id → element index the controller
/// needs in order to resolve `press_element` / `set_value` / `focus_element`.
///
/// Both functions walk the same prepared tree, so their ids always agree.
pub fn render_snapshot(root: &AxElement) -> RenderedSnapshot {
    let (prepared, mut stats) = prepare(root);
    let mut text = String::new();
    let mut elements = BTreeMap::new();
    if let Some(root) = prepared.as_ref() {
        emit(root, 0, &mut text, &mut elements, &mut stats);
    }
    RenderedSnapshot {
        text,
        stats,
        elements,
    }
}

fn prepare(root: &AxElement) -> (Option<AxElement>, SnapshotStats) {
    let mut stats = SnapshotStats::default();
    let mut budget = MAX_NODES;
    let mut next_id = 1usize;
    let prepared = prepare_node(root, 0, &mut budget, &mut next_id, &mut stats);
    (prepared, stats)
}

fn prepare_node(
    node: &AxElement,
    depth: usize,
    budget: &mut usize,
    next_id: &mut usize,
    stats: &mut SnapshotStats,
) -> Option<AxElement> {
    // A wrapper that carries nothing but its single child is layout noise: it
    // costs a node and a line and teaches the model nothing. The hop count is
    // bounded so a pathological chain cannot recurse past the depth cap.
    let mut node = node;
    let mut hops = 0usize;
    while hops < MAX_DEPTH && is_layout_noise(node) {
        let Some(child) = node.children_slice().first() else {
            break;
        };
        stats.dropped_noise += 1;
        node = child;
        hops += 1;
    }

    if depth > MAX_DEPTH {
        stats.truncated_depth = true;
        return None;
    }
    if *budget == 0 {
        stats.truncated_nodes = true;
        return None;
    }
    *budget -= 1;
    stats.nodes += 1;

    let id = format!("e{}", *next_id);
    *next_id += 1;

    let children = node.children_slice();
    let collapses = is_container_role(&node.role) && children.len() > MAX_CONTAINER_ROWS;
    let keep = if collapses {
        MAX_CONTAINER_ROWS
    } else {
        children.len()
    };

    let mut kept = Vec::new();
    for child in children.iter().take(keep) {
        if let Some(child) = prepare_node(child, depth + 1, budget, next_id, stats) {
            kept.push(child);
        }
    }
    if collapses {
        let hidden = children.len() - keep;
        stats.collapsed_rows += hidden;
        kept.push(collapse_marker(hidden, budget, next_id, stats));
    }

    Some(AxElement {
        id,
        role: node.role.clone(),
        subrole: node.subrole.clone(),
        name: node.name.clone(),
        // Secure values are dropped here, not only at render time, so nothing
        // downstream can reach a password through the id index.
        value: if is_secure_field(node) {
            None
        } else {
            node.value.as_deref().and_then(bounded_value)
        },
        description: node.description.clone(),
        frame: node.frame,
        enabled: node.enabled,
        focused: node.focused,
        actions: node.actions.clone(),
        children: if kept.is_empty() { None } else { Some(kept) },
        secure: node.secure,
        required: node.required,
    })
}

fn collapse_marker(
    hidden: usize,
    budget: &mut usize,
    next_id: &mut usize,
    stats: &mut SnapshotStats,
) -> AxElement {
    if *budget > 0 {
        *budget -= 1;
        stats.nodes += 1;
    }
    let id = format!("e{}", *next_id);
    *next_id += 1;
    let mut marker = AxElement::new("AXCollapsed", Some(&format!("…(+{hidden} more)")));
    marker.id = id;
    // The `scroll` label is the hint § 6.2 asks for: the rest is reachable.
    marker.actions = Some(vec!["Scroll".to_string()]);
    marker
}

fn is_layout_noise(node: &AxElement) -> bool {
    let is_layout_role = LAYOUT_ROLES
        .iter()
        .any(|role| role.eq_ignore_ascii_case(&node.role));
    let blank_name = node.name.as_deref().unwrap_or_default().trim().is_empty();
    let blank_value = node.value.as_deref().unwrap_or_default().trim().is_empty();
    is_layout_role
        && blank_name
        && blank_value
        && node.children_slice().len() == 1
        && !is_secure_field(node)
}

fn is_container_role(role: &str) -> bool {
    CONTAINER_ROLES
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(role))
}

fn bounded_value(value: &str) -> Option<String> {
    if value.chars().count() <= MAX_VALUE_CHARS {
        return Some(value.to_string());
    }
    let mut out: String = value.chars().take(MAX_VALUE_CHARS).collect();
    out.push('…');
    Some(out)
}

fn emit(
    node: &AxElement,
    depth: usize,
    text: &mut String,
    elements: &mut BTreeMap<String, AxElement>,
    stats: &mut SnapshotStats,
) {
    if stats.truncated_chars {
        return;
    }
    let line = format_line(node, depth);
    let cost = line.chars().count() + 1;
    if stats.chars + cost > MAX_CHARS {
        stats.truncated_chars = true;
        return;
    }
    stats.chars += cost;
    stats.rendered += 1;
    text.push_str(&line);
    text.push('\n');
    elements.insert(node.id.clone(), node.clone());
    for child in node.children_slice() {
        emit(child, depth + 1, text, elements, stats);
    }
}

fn format_line(node: &AxElement, depth: usize) -> String {
    let mut line = String::with_capacity(48);
    for _ in 0..depth {
        line.push_str(INDENT);
    }
    line.push_str(&node.id);
    line.push(' ');
    line.push_str(&node.role);
    if let Some(subrole) = node.subrole.as_deref() {
        line.push_str(" subrole=");
        line.push_str(subrole);
    }
    if let Some(name) = node.name.as_deref().filter(|name| !name.trim().is_empty()) {
        line.push_str(" \"");
        line.push_str(&escape(name));
        line.push('"');
    }
    let frame = node.frame;
    line.push_str(&format!(
        " ({},{} {}x{})",
        number(frame.x),
        number(frame.y),
        number(frame.width),
        number(frame.height)
    ));
    for action in node.actions.iter().flatten() {
        let label = action_label(action);
        if label.is_empty() {
            continue;
        }
        line.push(' ');
        line.push_str(&label);
    }
    if !is_secure_field(node) {
        if let Some(value) = node.value.as_deref() {
            line.push_str(" value=\"");
            line.push_str(&escape(value));
            line.push('"');
        }
    }
    if node.focused == Some(true) {
        line.push_str(" focus");
    }
    if !node.enabled {
        line.push_str(" disabled");
    }
    if node.required == Some(true) {
        line.push_str(" required");
    }
    if is_secure_field(node) && node.subrole.is_none() {
        line.push_str(" secure");
    }
    line
}

/// `AXPress` → `press`, `Invoke` → `invoke`: short verbs cost fewer tokens.
fn action_label(action: &str) -> String {
    let trimmed = action.trim();
    let bare = trimmed.strip_prefix("AX").unwrap_or(trimmed);
    bare.to_ascii_lowercase()
}

fn number(value: f64) -> String {
    if !value.is_finite() {
        return "0".to_string();
    }
    if value.fract() == 0.0 {
        format!("{value:.0}")
    } else {
        format!("{value:.1}")
    }
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(role: &str, name: &str) -> AxElement {
        AxElement::new(role, Some(name))
    }

    fn frame() -> Frame {
        Frame {
            x: 40.0,
            y: 120.0,
            width: 300.0,
            height: 28.0,
        }
    }

    #[test]
    fn rendering_marks_disabled_focused_value_and_required() {
        let tree = AxElement::new("AXWindow", Some("Fixture")).with_children(vec![
            plain("AXTextField", "Email")
                .with_frame(frame())
                .with_value("a@b.c")
                .focused(),
            plain("AXButton", "Submit")
                .with_actions(&["AXPress"])
                .disabled(),
            plain("AXTextField", "Card").required(),
        ]);
        let (text, stats) = render_tree(&tree);
        assert!(text.contains("e1 AXWindow \"Fixture\""));
        assert!(text.contains("e2 AXTextField \"Email\" (40,120 300x28) value=\"a@b.c\" focus"));
        assert!(text.contains("e3 AXButton \"Submit\" (0,0 0x0) press disabled"));
        assert!(text.contains("e4 AXTextField \"Card\" (0,0 0x0) required"));
        assert_eq!(stats.nodes, 4);
        assert_eq!(stats.rendered, 4);
        assert_eq!(stats.truncated(), None);
        // Children are indented one level under the window.
        assert!(text.contains("\n  e2 AXTextField"));
    }

    #[test]
    fn ids_are_deterministic_and_contiguous_in_pre_order() {
        let tree = AxElement::new("AXWindow", Some("W")).with_children(vec![
            plain("AXButton", "One"),
            AxElement::new("AXGroup", Some("G"))
                .with_children(vec![plain("AXButton", "Two"), plain("AXButton", "Three")]),
        ]);
        let first = render_snapshot(&tree);
        let second = render_snapshot(&tree);
        assert_eq!(first.text, second.text);
        assert_eq!(first.stats, second.stats);
        let ids: Vec<&str> = first
            .text
            .lines()
            .filter_map(|line| line.split_whitespace().next())
            .collect();
        assert_eq!(ids, vec!["e1", "e2", "e3", "e4", "e5"]);
        let keys: Vec<&str> = first.elements.keys().map(String::as_str).collect();
        assert_eq!(keys, vec!["e1", "e2", "e3", "e4", "e5"]);
        let resolved = first.elements.get("e4").expect("id resolves");
        assert_eq!(resolved.name.as_deref(), Some("Two"));
    }

    #[test]
    fn secure_fields_never_render_their_value() {
        let mut password = plain("AXTextField", "Password").with_value("hunter2");
        password.subrole = Some(SECURE_SUBROLE.to_string());
        password.frame = frame();
        let tree =
            AxElement::new("AXWindow", Some("Sign in")).with_children(vec![password.clone()]);

        assert!(is_secure_field(&password));
        let rendered = render_snapshot(&tree);
        assert!(!rendered.text.contains("hunter2"));
        assert!(rendered
            .text
            .contains("AXTextField subrole=AXSecureTextField \"Password\""));
        let resolved = rendered.elements.get("e2").expect("id resolves");
        assert_eq!(resolved.value, None);
        assert!(resolved.name.as_deref() == Some("Password"));

        // A backend that reports a flag instead of a subrole is redacted the same
        // way, and the line says why.
        let flagged = plain("textbox", "Pin").with_value("1234").secure();
        let rendered = render_snapshot(&flagged);
        assert!(is_secure_field(&flagged));
        assert!(!rendered.text.contains("1234"));
        assert!(rendered.text.contains("secure"));
    }

    #[test]
    fn list_containers_collapse_beyond_forty_rows() {
        let rows: Vec<AxElement> = (1..=60)
            .map(|index| plain("AXRow", &format!("Row {index}")))
            .collect();
        let tree = AxElement::new("AXList", Some("Results")).with_children(rows);
        let (text, stats) = render_tree(&tree);
        assert_eq!(stats.collapsed_rows, 20);
        assert!(text.contains("Row 40"));
        assert!(!text.contains("Row 41"));
        assert!(text.contains("…(+20 more)"));
        assert!(text.contains("AXCollapsed"));
        assert!(text.contains("scroll"));
        // Root + 40 rows + marker.
        assert_eq!(stats.nodes, 42);
    }

    #[test]
    fn node_cap_stops_the_walk_and_reports_it() {
        let children: Vec<AxElement> = (0..1300).map(|_| AxElement::new("A", None)).collect();
        let tree = AxElement::new("A", None).with_children(children);
        let (text, stats) = render_tree(&tree);
        assert_eq!(stats.nodes, MAX_NODES);
        assert_eq!(stats.rendered, MAX_NODES);
        assert!(stats.truncated_nodes);
        assert!(!stats.truncated_chars);
        assert_eq!(
            stats.truncated(),
            Some(Truncated {
                nodes: true,
                chars: false,
                depth: false
            })
        );
        assert_eq!(text.lines().count(), MAX_NODES);
    }

    #[test]
    fn depth_cap_stops_a_deep_chain() {
        let mut tree = plain("AXGroup", "level 20");
        for level in (0..20).rev() {
            tree = plain("AXGroup", &format!("level {level}")).with_children(vec![tree]);
        }
        let (text, stats) = render_tree(&tree);
        assert!(stats.truncated_depth);
        assert_eq!(stats.rendered, MAX_DEPTH + 1);
        assert!(text.contains("level 0"));
        assert!(!text.contains("level 20"));
        assert!(stats.truncated().is_some_and(|truncated| truncated.depth));
    }

    #[test]
    fn character_budget_truncates_instead_of_overflowing() {
        let long = "x".repeat(200);
        let children: Vec<AxElement> = (0..400)
            .map(|index| plain("AXButton", &format!("{index}-{long}")))
            .collect();
        let tree = AxElement::new("AXWindow", Some("Wide")).with_children(children);
        let (text, stats) = render_tree(&tree);
        assert!(stats.truncated_chars);
        assert!(!stats.truncated_nodes);
        assert!(stats.chars <= MAX_CHARS);
        assert!(text.chars().count() <= MAX_CHARS);
        assert!(stats.rendered < 400);
        // A cut never leaves a half line behind.
        assert!(text.ends_with('\n'));
    }

    #[test]
    fn values_are_bounded_so_one_field_cannot_eat_the_budget() {
        let tree = plain("AXTextField", "Body").with_value(&"y".repeat(1000));
        let (text, _) = render_tree(&tree);
        let line = text.lines().next().expect("one line");
        assert!(line.contains('…'));
        assert!(line.chars().count() < MAX_VALUE_CHARS + 64);
    }

    #[test]
    fn layout_noise_is_dropped_but_the_child_survives() {
        let noisy = AxElement::new("AXGroup", None).with_children(vec![AxElement::new(
            "AXGenericElement",
            None,
        )
        .with_children(vec![plain("AXButton", "Save")])]);
        let tree = AxElement::new("AXWindow", Some("W")).with_children(vec![noisy]);
        let rendered = render_snapshot(&tree);
        assert!(!rendered.text.contains("AXGroup"));
        assert!(!rendered.text.contains("AXGenericElement"));
        assert!(rendered.text.contains("e2 AXButton \"Save\""));
        assert_eq!(rendered.stats.dropped_noise, 2);

        // A named group is information, not noise.
        let named = AxElement::new("AXGroup", Some("Toolbar"))
            .with_children(vec![plain("AXButton", "Save")]);
        let tree = AxElement::new("AXWindow", Some("W")).with_children(vec![named]);
        let rendered = render_snapshot(&tree);
        assert!(rendered.text.contains("AXGroup \"Toolbar\""));
        assert_eq!(rendered.stats.dropped_noise, 0);
    }

    #[test]
    fn quoted_names_are_escaped() {
        let tree = plain("AXButton", "Say \"hi\"\nthere");
        let (text, _) = render_tree(&tree);
        assert!(text.contains("\\\"hi\\\""));
        assert!(text.contains("\\n"));
        assert_eq!(text.lines().count(), 1);
    }
}
