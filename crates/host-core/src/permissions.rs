use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms};

/// The three permission modes, ordered from strictest to widest. The
/// declaration order is the comparison order: `Ask < AcceptEdits < Auto`.
///
/// A turn can carry a ceiling (a remote turn's effective mode). Every tool
/// admission then uses the strictest of the session/global mode, the caller's
/// scope, and that ceiling, so no later widening can raise a running turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum PermissionMode {
    Ask,
    AcceptEdits,
    Auto,
}

impl PermissionMode {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "ask" => Some(Self::Ask),
            "accept-edits" => Some(Self::AcceptEdits),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }

    /// Unknown strings fail closed: an unexpected persisted mode never
    /// becomes a broader permission mode.
    pub(crate) fn parse_or_ask(value: &str) -> Self {
        Self::parse(value).unwrap_or(Self::Ask)
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::AcceptEdits => "accept-edits",
            Self::Auto => "auto",
        }
    }
}

/// The strictest mode in a set; an empty set is `Ask`.
pub(crate) fn strictest(modes: impl IntoIterator<Item = PermissionMode>) -> PermissionMode {
    modes.into_iter().min().unwrap_or(PermissionMode::Ask)
}

/// Collapse a resolved base mode and an optional per-turn ceiling. An
/// unparsable ceiling fails closed to `Ask`; an absent ceiling leaves the
/// base mode untouched.
pub(crate) fn resolve_effective_mode(base: &str, ceiling: Option<&str>) -> String {
    let base = PermissionMode::parse_or_ask(base);
    match ceiling {
        None => base.as_str().to_string(),
        Some(value) => strictest([base, PermissionMode::parse_or_ask(value)])
            .as_str()
            .to_string(),
    }
}

/// Longest string leaf kept in a permission request's args preview. Full args
/// (e.g. a Write's whole file content) would otherwise cross every stdio/IPC
/// hop and stall the renderer right as the dialog opens.
const ARGS_PREVIEW_MAX_CHARS: usize = 2_000;

fn preview_value(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::String(s) => {
            let total = s.chars().count();
            if total <= ARGS_PREVIEW_MAX_CHARS {
                return value.clone();
            }
            let head: String = s.chars().take(ARGS_PREVIEW_MAX_CHARS).collect();
            serde_json::Value::String(format!(
                "{head}… (+{} chars)",
                total - ARGS_PREVIEW_MAX_CHARS
            ))
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(preview_value).collect())
        }
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), preview_value(v)))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionDecision {
    AllowOnce,
    AllowSession,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub request_id: String,
    pub session_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub risk: Risk,
    pub args_preview: serde_json::Value,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_shell_id: Option<String>,
}

pub struct PermissionRequestParams<'a> {
    pub session_id: &'a str,
    pub tool_call_id: &'a str,
    pub tool_name: &'a str,
    pub args_preview: serde_json::Value,
    pub reason: &'a str,
    pub declared_risk: Option<&'a str>,
    pub command_shell_id: Option<&'a str>,
}

pub struct PermissionEvaluationParams<'a> {
    pub session_id: &'a str,
    pub tool_name: &'a str,
    pub mode: &'a str,
    pub permission_mode: &'a str,
    pub session_grants: &'a HashMap<String, Vec<String>>,
    pub declared_risk: Option<&'a str>,
    pub requires_external_path_permission: bool,
    pub plan_safe_actions: Option<&'a [String]>,
    /// A confirmation-class action: ask unless the session already granted the
    /// tool, regardless of the permission mode.
    pub requires_confirmation: bool,
}

#[derive(Debug)]
struct Pending {
    /// Creation time used by the `permissions.pending` read and ordering.
    created_at_ms: i64,
    /// Arrival order; two requests can share a millisecond.
    sequence: u64,
    session_id: String,
    tool_call_id: String,
    /// The request as it was emitted, already preview-bounded, so a client
    /// that attaches after the notification can render the same card.
    request: PermissionRequest,
    tx: Option<tokio::sync::oneshot::Sender<PermissionDecision>>,
}

/// One open permission request as returned by `permissions.pending`
/// (D374/D375). Pending requests are Host state, not connection state: a
/// late-attaching client reads them here instead of missing the notification.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPermission {
    #[serde(flatten)]
    pub request: PermissionRequest,
    pub created_at: String,
}

#[derive(Default)]
pub struct PermissionManager {
    pending: HashMap<String, Pending>,
    next_sequence: u64,
}

impl PermissionManager {
    pub fn tool_risk_with_declared(tool_name: &str, declared: Option<&str>) -> Risk {
        match tool_name {
            "Read" | "Glob" | "Grep" | "ScheduledTaskList" | "TodoWrite" => Risk::Low,
            "Write" | "Edit" | "Bash" | "GenerateImages" | "Computer" => Risk::High,
            // One Browser tool spans read-only inspection and page-mutating
            // actions, so the caller raises the declaration for the action it
            // is about to run (`evaluate`, `cdp`). An undeclared call is the
            // ordinary page interaction class, never a low-risk grant.
            "Browser" => match declared {
                Some("high") => Risk::High,
                _ => Risk::Medium,
            },
            name if name.starts_with("plugin_") => match declared {
                Some("low") => Risk::Low,
                Some("high") => Risk::High,
                Some("medium") => Risk::Medium,
                // A missing or malformed manifest declaration is not a
                // low-risk grant. Medium preserves the normal approval path.
                _ => Risk::Medium,
            },
            // MCP servers are user-configured but their tools are opaque; a
            // self-declared annotation comes from the server, so it is not
            // trusted and never lowers the approval path.
            name if name.starts_with("mcp_") => Risk::Medium,
            _ => Risk::Medium,
        }
    }

    /// The shared contract-mode allowlist. Plan and Goal expose the same
    /// read/inspect core plus Bash; only their submit tool differs, and that one
    /// is a sidecar-side tool that never reaches this gate. `new_context` is
    /// sidecar-side too, and listed so the two sides of the bridge agree.
    pub fn plan_mode_allows(tool_name: &str) -> bool {
        matches!(
            tool_name,
            "Read" | "Glob" | "Grep" | "Bash" | "BrowserPreview" | "new_context"
        )
    }

    /// Auto-decision with an effective permission mode (D115).
    ///
    /// `permission_mode` is the already-resolved effective mode — the
    /// caller collapses `inherit` against the global default before calling.
    /// The contract modes' hard deny for unavailable tools stays above every
    /// permission mode: `auto` cannot re-enable Write/Edit/plugins in Plan or
    /// Goal.
    #[cfg(test)]
    pub fn evaluate_auto_with_permission_mode(
        &self,
        session_id: &str,
        tool_name: &str,
        mode: &str,
        permission_mode: &str,
        session_grants: &HashMap<String, Vec<String>>,
    ) -> Option<PermissionDecision> {
        self.evaluate_auto_with_permission_mode_and_risk(PermissionEvaluationParams {
            session_id,
            tool_name,
            mode,
            permission_mode,
            session_grants,
            declared_risk: None,
            requires_external_path_permission: false,
            plan_safe_actions: None,
            requires_confirmation: false,
        })
    }

    #[cfg(test)]
    pub fn evaluate_auto_with_permission_mode_and_risk(
        &self,
        params: PermissionEvaluationParams<'_>,
    ) -> Option<PermissionDecision> {
        self.evaluate_auto_with_permission_mode_and_risk_and_path(params)
    }

    /// Evaluate a tool that explicitly targets a path outside the session's
    /// workspace and scratch roots. Outside-path access is an exception to the
    /// normal low-risk auto-allow rule: `auto` allows it, while every other
    /// mode needs a card (unless the session already granted this tool).
    pub fn evaluate_auto_with_permission_mode_and_risk_and_path(
        &self,
        params: PermissionEvaluationParams<'_>,
    ) -> Option<PermissionDecision> {
        let PermissionEvaluationParams {
            session_id,
            tool_name,
            mode,
            permission_mode,
            session_grants,
            declared_risk,
            requires_external_path_permission,
            plan_safe_actions,
            requires_confirmation,
        } = params;
        // The contract modes' tool allowlist is authoritative. This check
        // intentionally precedes low-risk classification, auto, grants, and
        // scratch paths, and covers Goal as well as Plan (D198).
        //
        // Plugin tools get a narrow carve-out: a plugin may declare a
        // non-empty `planSafeActions` list (ADR 0211). When the runtime
        // forwards that list, host-core admits the plugin tool in
        // contract modes and the plugin-runtime enforces the per-action
        // restriction at execute time. Without the list the plugin tool
        // stays Plan-denied, exactly as ADR 0052 / ADR 0053 require.
        //
        // The builtin Browser tool uses the same carve-out for a different
        // reason: it is a single tool whose Plan-safe subset is one action, so
        // the runtime forwards the list only when the action being called is in
        // it. An empty or absent list is a deny, which keeps a stale runtime
        // from admitting `click`, `fill`, or `evaluate` in a contract mode.
        if crate::sessions::is_contract_mode(mode) && !Self::plan_mode_allows(tool_name) {
            if tool_name.starts_with("plugin_") || tool_name == "Browser" {
                if let Some(actions) = plan_safe_actions {
                    if !actions.is_empty() {
                        // Fall through. For a plugin tool the plugin-runtime
                        // gates the actual action; for Browser the runtime
                        // already forwarded only the action being called.
                    } else {
                        return Some(PermissionDecision::Deny);
                    }
                } else {
                    return Some(PermissionDecision::Deny);
                }
            } else {
                return Some(PermissionDecision::Deny);
            }
        }

        // A confirmation-class action keeps its card in every permission mode,
        // including `auto`: the caller already decided this effect is the kind a
        // user wants to see. A session grant is the one standing answer.
        if requires_confirmation {
            if session_grants
                .get(session_id)
                .map(|g| g.iter().any(|t| t == tool_name))
                .unwrap_or(false)
            {
                return Some(PermissionDecision::AllowSession);
            }
            return None;
        }

        if requires_external_path_permission {
            if permission_mode == "auto" {
                return Some(PermissionDecision::AllowOnce);
            }
            if session_grants
                .get(session_id)
                .map(|g| g.iter().any(|t| t == tool_name))
                .unwrap_or(false)
            {
                return Some(PermissionDecision::AllowSession);
            }
            return None;
        }

        let risk = Self::tool_risk_with_declared(tool_name, declared_risk);
        if matches!(risk, Risk::Low) {
            return Some(PermissionDecision::AllowOnce);
        }
        let mode_allows = match permission_mode {
            "auto" => true,
            "accept-edits" => matches!(tool_name, "Write" | "Edit"),
            _ => false,
        };
        if mode_allows {
            return Some(PermissionDecision::AllowOnce);
        }
        if session_grants
            .get(session_id)
            .map(|g| g.iter().any(|t| t == tool_name))
            .unwrap_or(false)
        {
            return Some(PermissionDecision::AllowSession);
        }
        None
    }

    #[cfg(test)]
    pub fn create_request(
        &mut self,
        session_id: &str,
        tool_call_id: &str,
        tool_name: &str,
        args_preview: serde_json::Value,
        reason: &str,
    ) -> (
        PermissionRequest,
        tokio::sync::oneshot::Receiver<PermissionDecision>,
    ) {
        self.create_request_with_risk_and_shell(PermissionRequestParams {
            session_id,
            tool_call_id,
            tool_name,
            args_preview,
            reason,
            declared_risk: None,
            command_shell_id: None,
        })
    }

    pub fn create_request_with_risk_and_shell(
        &mut self,
        params: PermissionRequestParams<'_>,
    ) -> (
        PermissionRequest,
        tokio::sync::oneshot::Receiver<PermissionDecision>,
    ) {
        let PermissionRequestParams {
            session_id,
            tool_call_id,
            tool_name,
            args_preview,
            reason,
            declared_risk,
            command_shell_id,
        } = params;
        let request_id = Uuid::new_v4().to_string();
        let request = PermissionRequest {
            request_id: request_id.clone(),
            session_id: session_id.to_string(),
            tool_call_id: tool_call_id.to_string(),
            tool_name: tool_name.to_string(),
            risk: Self::tool_risk_with_declared(tool_name, declared_risk),
            args_preview: preview_value(&args_preview),
            reason: reason.to_string(),
            command_shell_id: command_shell_id.map(str::to_string),
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.next_sequence += 1;
        self.pending.insert(
            request_id,
            Pending {
                created_at_ms: now_ms(),
                sequence: self.next_sequence,
                session_id: session_id.to_string(),
                tool_call_id: tool_call_id.to_string(),
                request: request.clone(),
                tx: Some(tx),
            },
        );
        (request, rx)
    }

    /// Open requests, oldest first, optionally scoped to one session. Requests
    /// remain open until an explicit decision or cancellation settles them.
    pub fn pending_requests(&self, session_id: Option<&str>) -> Vec<PendingPermission> {
        let mut open: Vec<&Pending> = self
            .pending
            .values()
            .filter(|pending| session_id.is_none_or(|id| pending.session_id == id))
            .collect();
        open.sort_by_key(|pending| (pending.created_at_ms, pending.sequence));
        open.into_iter()
            .map(|pending| PendingPermission {
                request: pending.request.clone(),
                created_at: ms_to_ts(pending.created_at_ms),
            })
            .collect()
    }

    pub fn resolve(
        &mut self,
        request_id: &str,
        decision: PermissionDecision,
    ) -> Result<(), String> {
        let Some(mut pending) = self.pending.remove(request_id) else {
            return Err("NOT_FOUND".into());
        };
        if let Some(tx) = pending.tx.take() {
            let _ = tx.send(decision);
        }
        Ok(())
    }

    /// Remove a request because its tool call was aborted. Sending deny also
    /// wakes a waiter that raced the cancellation signal; the caller still
    /// returns TOOL_ABORTED because cancellation is authoritative.
    pub fn cancel(&mut self, request_id: &str) -> bool {
        let Some(mut pending) = self.pending.remove(request_id) else {
            return false;
        };
        if let Some(tx) = pending.tx.take() {
            let _ = tx.send(PermissionDecision::Deny);
        }
        true
    }

    pub fn cancel_for_tool(&mut self, session_id: &str, tool_call_id: &str) -> bool {
        let request_id = self
            .pending
            .iter()
            .find(|(_, pending)| {
                pending.session_id == session_id && pending.tool_call_id == tool_call_id
            })
            .map(|(request_id, _)| request_id.clone());
        request_id.is_some_and(|request_id| self.cancel(&request_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_grants() -> HashMap<String, Vec<String>> {
        HashMap::new()
    }

    #[test]
    fn permission_modes_order_from_strictest_to_widest() {
        assert!(PermissionMode::Ask < PermissionMode::AcceptEdits);
        assert!(PermissionMode::AcceptEdits < PermissionMode::Auto);
        assert_eq!(strictest([]), PermissionMode::Ask);
        assert_eq!(
            strictest([
                PermissionMode::Auto,
                PermissionMode::Ask,
                PermissionMode::AcceptEdits,
            ]),
            PermissionMode::Ask
        );
        assert_eq!(
            PermissionMode::parse("accept-edits"),
            Some(PermissionMode::AcceptEdits)
        );
        assert_eq!(PermissionMode::parse("inherit"), None);
    }

    #[test]
    fn resolve_effective_mode_never_widens_and_fails_closed() {
        assert_eq!(resolve_effective_mode("auto", None), "auto");
        assert_eq!(resolve_effective_mode("auto", Some("ask")), "ask");
        assert_eq!(resolve_effective_mode("ask", Some("auto")), "ask");
        assert_eq!(
            resolve_effective_mode("accept-edits", Some("auto")),
            "accept-edits"
        );
        // An unexpected ceiling string must never mean "auto".
        assert_eq!(resolve_effective_mode("auto", Some("nonsense")), "ask");
        assert_eq!(resolve_effective_mode("nonsense", None), "ask");
    }

    #[test]
    fn pending_requests_lists_open_requests_until_resolved() {
        let mut pm = PermissionManager::default();
        let (first, _rx1) = pm.create_request(
            "session-a",
            "call-1",
            "Bash",
            serde_json::json!({ "command": "ls" }),
            "high risk",
        );
        let (second, _rx2) = pm.create_request(
            "session-b",
            "call-2",
            "Write",
            serde_json::json!({ "path": "x" }),
            "high risk",
        );
        let all = pm.pending_requests(None);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].request.request_id, first.request_id);
        assert_eq!(all[0].request.tool_name, "Bash");
        let scoped = pm.pending_requests(Some("session-b"));
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].request.request_id, second.request_id);
        pm.resolve(&first.request_id, PermissionDecision::Deny)
            .unwrap();
        assert_eq!(pm.pending_requests(None).len(), 1);
        pm.cancel(&second.request_id);
        assert!(pm.pending_requests(None).is_empty());
    }

    #[test]
    fn pending_permissions_remain_resolvable_without_deadline() {
        let mut pm = PermissionManager::default();
        let (request, _rx) = pm.create_request(
            "session-a",
            "call-1",
            "Bash",
            serde_json::json!({ "command": "ls" }),
            "high risk",
        );
        let pending = pm
            .pending
            .get_mut(&request.request_id)
            .expect("request is pending");
        pending.created_at_ms = pending.created_at_ms.saturating_sub(121_000);

        assert_eq!(pm.pending_requests(None).len(), 1);
        assert!(pm
            .resolve(&request.request_id, PermissionDecision::AllowOnce)
            .is_ok());
    }

    #[test]
    fn ask_mode_prompts_for_high_risk() {
        let pm = PermissionManager::default();
        for tool in ["Write", "Edit", "Bash"] {
            let d = pm.evaluate_auto_with_permission_mode("s", tool, "agent", "ask", &no_grants());
            assert!(d.is_none(), "{tool} should prompt under ask");
        }
    }

    #[test]
    fn accept_edits_allows_file_tools_only() {
        let pm = PermissionManager::default();
        for tool in ["Write", "Edit"] {
            let d = pm.evaluate_auto_with_permission_mode(
                "s",
                tool,
                "agent",
                "accept-edits",
                &no_grants(),
            );
            assert_eq!(d, Some(PermissionDecision::AllowOnce), "{tool}");
        }
        let bash = pm.evaluate_auto_with_permission_mode(
            "s",
            "Bash",
            "agent",
            "accept-edits",
            &no_grants(),
        );
        assert!(bash.is_none(), "Bash still prompts under accept-edits");
    }

    #[test]
    fn auto_allows_all_high_risk_in_agent_mode() {
        let pm = PermissionManager::default();
        for tool in ["Write", "Edit", "Bash", "plugin_x_run"] {
            let d = pm.evaluate_auto_with_permission_mode("s", tool, "agent", "auto", &no_grants());
            assert!(
                matches!(d, Some(PermissionDecision::AllowOnce)),
                "{tool} should auto-allow"
            );
        }
    }

    #[test]
    fn plugin_risk_preserves_valid_declarations_and_defaults_to_medium() {
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("plugin_x_run", Some("low")),
            Risk::Low
        ));
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("plugin_x_run", Some("medium")),
            Risk::Medium
        ));
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("plugin_x_run", Some("high")),
            Risk::High
        ));
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("plugin_x_run", None),
            Risk::Medium
        ));
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("plugin_x_run", Some("invalid")),
            Risk::Medium
        ));
    }

    #[test]
    fn plan_mode_denies_unavailable_tools_regardless_of_permission_mode() {
        let pm = PermissionManager::default();
        for mode in ["ask", "accept-edits", "auto"] {
            let d = pm.evaluate_auto_with_permission_mode("s", "Write", "plan", mode, &no_grants());
            assert_eq!(d, Some(PermissionDecision::Deny), "plan + {mode}");
        }
    }

    #[test]
    fn plan_bash_follows_permission_mode() {
        let pm = PermissionManager::default();
        assert_eq!(
            pm.evaluate_auto_with_permission_mode("s", "Bash", "plan", "ask", &no_grants()),
            None
        );
        assert_eq!(
            pm.evaluate_auto_with_permission_mode("s", "Bash", "plan", "auto", &no_grants()),
            Some(PermissionDecision::AllowOnce)
        );
    }

    #[test]
    fn plan_denial_wins_over_grants_and_scratch_exceptions() {
        let pm = PermissionManager::default();
        let mut grants = HashMap::new();
        grants.insert(
            "s".to_string(),
            vec!["Write".to_string(), "plugin_x_run".to_string()],
        );
        for tool in ["Write", "Edit", "plugin_x_run", "unknown"] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode("s", tool, "plan", "auto", &grants),
                Some(PermissionDecision::Deny),
                "{tool} must be denied in plan"
            );
        }
    }

    #[test]
    fn goal_mode_shares_plans_hard_deny_and_bash_semantics() {
        let pm = PermissionManager::default();
        let mut grants = HashMap::new();
        grants.insert(
            "s".to_string(),
            vec!["Write".to_string(), "plugin_x_run".to_string()],
        );
        for tool in ["Write", "Edit", "plugin_x_run", "unknown"] {
            for mode in ["ask", "accept-edits", "auto"] {
                assert_eq!(
                    pm.evaluate_auto_with_permission_mode("s", tool, "goal", mode, &grants),
                    Some(PermissionDecision::Deny),
                    "{tool} must be denied in goal + {mode}"
                );
            }
        }
        assert_eq!(
            pm.evaluate_auto_with_permission_mode("s", "Bash", "goal", "ask", &no_grants()),
            None
        );
        assert_eq!(
            pm.evaluate_auto_with_permission_mode("s", "Bash", "goal", "auto", &no_grants()),
            Some(PermissionDecision::AllowOnce)
        );
    }

    #[test]
    fn low_risk_auto_allows_in_every_mode() {
        let pm = PermissionManager::default();
        for mode in ["ask", "accept-edits", "auto"] {
            let d = pm.evaluate_auto_with_permission_mode("s", "Read", "agent", mode, &no_grants());
            assert_eq!(d, Some(PermissionDecision::AllowOnce), "Read + {mode}");
        }
    }

    /// TodoWrite is the session checklist: low risk, so the normal permission
    /// modes never prompt for it inside Agent mode, and part of the contract
    /// modes' hard deny — a Plan/Goal checklist is negotiated through the
    /// proposal instead of written directly.
    #[test]
    fn todo_write_is_low_risk_in_agent_and_denied_in_contract_modes() {
        let pm = PermissionManager::default();
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("TodoWrite", None),
            Risk::Low
        ));
        for mode in ["ask", "accept-edits", "auto"] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode(
                    "s",
                    "TodoWrite",
                    "agent",
                    mode,
                    &no_grants()
                ),
                Some(PermissionDecision::AllowOnce),
                "agent + {mode}"
            );
        }
        let mut grants = HashMap::new();
        grants.insert("s".to_string(), vec!["TodoWrite".to_string()]);
        for contract in ["plan", "goal"] {
            for mode in ["ask", "accept-edits", "auto"] {
                assert_eq!(
                    pm.evaluate_auto_with_permission_mode(
                        "s",
                        "TodoWrite",
                        contract,
                        mode,
                        &grants
                    ),
                    Some(PermissionDecision::Deny),
                    "{contract} + {mode} denies even with a session grant"
                );
            }
        }
        assert!(!PermissionManager::plan_mode_allows("TodoWrite"));
    }

    #[test]
    fn external_paths_prompt_for_low_risk_tools_outside_auto() {
        let pm = PermissionManager::default();
        for mode in ["ask", "accept-edits"] {
            let decision = pm.evaluate_auto_with_permission_mode_and_risk_and_path(
                PermissionEvaluationParams {
                    session_id: "s",
                    tool_name: "Read",
                    mode: "agent",
                    permission_mode: mode,
                    session_grants: &no_grants(),
                    declared_risk: None,
                    requires_external_path_permission: true,
                    plan_safe_actions: None,
                    requires_confirmation: false,
                },
            );
            assert_eq!(
                decision, None,
                "Read outside workspace must prompt in {mode}"
            );
        }
        let auto =
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "Read",
                mode: "agent",
                permission_mode: "auto",
                session_grants: &no_grants(),
                declared_risk: None,
                requires_external_path_permission: true,
                plan_safe_actions: None,
                requires_confirmation: false,
            });
        assert_eq!(auto, Some(PermissionDecision::AllowOnce));
    }

    #[test]
    fn external_path_session_grant_still_applies() {
        let pm = PermissionManager::default();
        let mut grants = HashMap::new();
        grants.insert("s".to_string(), vec!["Grep".to_string()]);
        let decision =
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "Grep",
                mode: "plan",
                permission_mode: "ask",
                session_grants: &grants,
                declared_risk: None,
                requires_external_path_permission: true,
                plan_safe_actions: None,
                requires_confirmation: false,
            });
        assert_eq!(decision, Some(PermissionDecision::AllowSession));
    }

    #[test]
    fn session_grants_still_apply_under_ask() {
        let pm = PermissionManager::default();
        let mut grants = HashMap::new();
        grants.insert("s".to_string(), vec!["Bash".to_string()]);
        let d = pm.evaluate_auto_with_permission_mode("s", "Bash", "agent", "ask", &grants);
        assert_eq!(d, Some(PermissionDecision::AllowSession));
    }

    #[test]
    fn mcp_tools_default_to_medium_and_ignore_declared_risk() {
        for declared in [
            None,
            Some("low"),
            Some("medium"),
            Some("high"),
            Some("bogus"),
        ] {
            assert!(
                matches!(
                    PermissionManager::tool_risk_with_declared("mcp_srv_tool", declared),
                    Risk::Medium
                ),
                "mcp tool with declared {declared:?} must be medium"
            );
        }
    }

    #[test]
    fn mcp_tools_prompt_under_ask_and_accept_edits() {
        let pm = PermissionManager::default();
        for mode in ["ask", "accept-edits"] {
            for declared in [None, Some("low")] {
                let d =
                    pm.evaluate_auto_with_permission_mode_and_risk(PermissionEvaluationParams {
                        session_id: "s",
                        tool_name: "mcp_srv_tool",
                        mode: "agent",
                        permission_mode: mode,
                        session_grants: &no_grants(),
                        declared_risk: declared,
                        requires_external_path_permission: false,
                        plan_safe_actions: None,
                        requires_confirmation: false,
                    });
                assert!(
                    d.is_none(),
                    "mcp tool must prompt under {mode} ({declared:?})"
                );
            }
        }
    }

    #[test]
    fn mcp_tools_auto_allow_under_auto() {
        let pm = PermissionManager::default();
        let d = pm.evaluate_auto_with_permission_mode(
            "s",
            "mcp_srv_tool",
            "agent",
            "auto",
            &no_grants(),
        );
        assert_eq!(d, Some(PermissionDecision::AllowOnce));
    }

    #[test]
    fn mcp_session_grant_skips_prompt() {
        let pm = PermissionManager::default();
        let mut grants = HashMap::new();
        grants.insert("s".to_string(), vec!["mcp_srv_tool".to_string()]);
        let d = pm.evaluate_auto_with_permission_mode("s", "mcp_srv_tool", "agent", "ask", &grants);
        assert_eq!(d, Some(PermissionDecision::AllowSession));
        let other =
            pm.evaluate_auto_with_permission_mode("s", "mcp_srv_other", "agent", "ask", &grants);
        assert!(other.is_none(), "grant is scoped to the exact tool name");
    }

    #[test]
    fn mcp_tools_denied_in_contract_modes() {
        let pm = PermissionManager::default();
        let mut grants = HashMap::new();
        grants.insert("s".to_string(), vec!["mcp_srv_tool".to_string()]);
        for contract in ["plan", "goal"] {
            for mode in ["ask", "accept-edits", "auto"] {
                assert_eq!(
                    pm.evaluate_auto_with_permission_mode(
                        "s",
                        "mcp_srv_tool",
                        contract,
                        mode,
                        &grants
                    ),
                    Some(PermissionDecision::Deny),
                    "mcp tool must be denied in {contract} + {mode}"
                );
            }
        }
    }

    #[test]
    fn contract_mode_admits_plugin_tools_only_with_plan_safe_actions() {
        let pm = PermissionManager::default();
        let denied =
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "plugin_x_run",
                mode: "plan",
                permission_mode: "auto",
                session_grants: &no_grants(),
                declared_risk: None,
                requires_external_path_permission: false,
                plan_safe_actions: None,
                requires_confirmation: false,
            });
        assert_eq!(denied, Some(PermissionDecision::Deny));

        let empty: [String; 0] = [];
        let empty_denied =
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "plugin_x_run",
                mode: "goal",
                permission_mode: "auto",
                session_grants: &no_grants(),
                declared_risk: None,
                requires_external_path_permission: false,
                plan_safe_actions: Some(&empty),
                requires_confirmation: false,
            });
        assert_eq!(empty_denied, Some(PermissionDecision::Deny));

        let actions = ["navigate".to_string()];
        let admitted =
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "plugin_x_run",
                mode: "plan",
                permission_mode: "auto",
                session_grants: &no_grants(),
                declared_risk: None,
                requires_external_path_permission: false,
                plan_safe_actions: Some(&actions),
                requires_confirmation: false,
            });
        assert_eq!(admitted, Some(PermissionDecision::AllowOnce));
    }

    #[test]
    fn contract_modes_admit_browser_only_for_a_forwarded_plan_safe_action() {
        let pm = PermissionManager::default();
        let evaluate = |mode: &str, actions: Option<&[String]>| {
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "Browser",
                mode,
                permission_mode: "auto",
                session_grants: &no_grants(),
                declared_risk: None,
                requires_external_path_permission: false,
                plan_safe_actions: actions,
                requires_confirmation: false,
            })
        };
        // A stale runtime that forwards no list must not admit plain page
        // interaction in a contract mode.
        assert_eq!(evaluate("plan", None), Some(PermissionDecision::Deny));
        assert_eq!(evaluate("goal", None), Some(PermissionDecision::Deny));
        let empty: [String; 0] = [];
        assert_eq!(
            evaluate("plan", Some(&empty)),
            Some(PermissionDecision::Deny)
        );
        // The runtime forwards the action it is about to run only when that
        // action is read-only.
        let snapshot = ["snapshot".to_string()];
        assert_eq!(
            evaluate("plan", Some(&snapshot)),
            Some(PermissionDecision::AllowOnce)
        );
        assert_eq!(
            evaluate("goal", Some(&snapshot)),
            Some(PermissionDecision::AllowOnce)
        );
    }

    #[test]
    fn browser_risk_follows_the_declared_action_class() {
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("Browser", None),
            Risk::Medium
        ));
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("Browser", Some("low")),
            Risk::Medium
        ));
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("Browser", Some("high")),
            Risk::High
        ));
        // Undeclared medium risk still needs an explicit decision outside auto.
        let manager = PermissionManager::default();
        let grants = HashMap::new();
        assert!(manager
            .evaluate_auto_with_permission_mode("s", "Browser", "agent", "ask", &grants)
            .is_none());
        assert_eq!(
            manager.evaluate_auto_with_permission_mode("s", "Browser", "agent", "auto", &grants),
            Some(PermissionDecision::AllowOnce)
        );
    }

    #[test]
    fn computer_use_is_high_risk_and_denied_in_contract_modes() {
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("Computer", None),
            Risk::High
        ));
        let manager = PermissionManager::default();
        let grants = HashMap::new();
        for mode in ["ask", "accept-edits"] {
            assert!(manager
                .evaluate_auto_with_permission_mode("s", "Computer", "agent", mode, &grants)
                .is_none());
        }
        for contract in ["plan", "goal"] {
            assert_eq!(
                manager
                    .evaluate_auto_with_permission_mode("s", "Computer", contract, "auto", &grants),
                Some(PermissionDecision::Deny),
                "Computer must stay unavailable in {contract}"
            );
        }
    }

    #[test]
    fn a_confirmation_class_action_asks_in_every_mode_until_granted() {
        let pm = PermissionManager::default();
        let evaluate = |grants: &HashMap<String, Vec<String>>, mode: &str| {
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "Browser",
                mode: "agent",
                permission_mode: mode,
                session_grants: grants,
                declared_risk: None,
                requires_external_path_permission: false,
                plan_safe_actions: None,
                requires_confirmation: true,
            })
        };
        // Auto is the mode that would otherwise allow a medium-risk tool; a
        // confirmation class still asks.
        for mode in ["auto", "ask", "accept-edits"] {
            assert_eq!(evaluate(&no_grants(), mode), None, "mode {mode} must ask");
        }
        // A session grant is the standing answer.
        let mut grants = HashMap::new();
        grants.insert("s".to_string(), vec!["Browser".to_string()]);
        assert_eq!(
            evaluate(&grants, "auto"),
            Some(PermissionDecision::AllowSession)
        );
        // The contract modes' hard deny still wins: without a forwarded
        // read-only action, Plan refuses the tool before the card is even a
        // question. (A read-only action is never confirmation-class, so the
        // two never combine in practice.)
        let denied =
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "Browser",
                mode: "plan",
                permission_mode: "auto",
                session_grants: &no_grants(),
                declared_risk: None,
                requires_external_path_permission: false,
                plan_safe_actions: None,
                requires_confirmation: true,
            });
        assert_eq!(denied, Some(PermissionDecision::Deny));
    }

    #[test]
    fn args_preview_truncates_long_strings() {
        let mut pm = PermissionManager::default();
        let content = "x".repeat(50_000);
        let args = serde_json::json!({ "path": "a.txt", "content": content });
        let (req, _rx) = pm.create_request("s", "tc1", "Write", args, "reason");
        let preview = req.args_preview.get("content").unwrap().as_str().unwrap();
        assert!(
            preview.chars().count() < 2_100,
            "content capped: {}",
            preview.len()
        );
        assert!(preview.ends_with("… (+48000 chars)"));
        assert_eq!(
            req.args_preview.get("path").unwrap().as_str().unwrap(),
            "a.txt"
        );
    }
}

#[cfg(test)]
mod image_generation_tests {
    use super::*;

    #[test]
    fn image_generation_requires_approval_and_is_not_plan_safe() {
        assert!(matches!(
            PermissionManager::tool_risk_with_declared("GenerateImages", None),
            Risk::High
        ));
        let manager = PermissionManager::default();
        let grants = HashMap::new();
        for mode in ["ask", "accept-edits"] {
            assert!(manager
                .evaluate_auto_with_permission_mode("s", "GenerateImages", "agent", mode, &grants)
                .is_none());
        }
        assert_eq!(
            manager.evaluate_auto_with_permission_mode(
                "s",
                "GenerateImages",
                "plan",
                "auto",
                &grants
            ),
            Some(PermissionDecision::Deny)
        );
        assert_eq!(
            manager.evaluate_auto_with_permission_mode(
                "s",
                "GenerateImages",
                "goal",
                "auto",
                &grants
            ),
            Some(PermissionDecision::Deny)
        );
    }
}
