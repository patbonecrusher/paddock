//! Knows when a Claude Code session is blocked on a question for the user.
//!
//! Claude Code's own files do not say this, so a hook (`hooks/paddock-hook`)
//! saves the latest hook event of each session as `events/<session>.json`.

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

fn event_path(dir: &Path, session: &str) -> PathBuf {
    dir.join("events").join(format!("{session}.json"))
}

/// The prompt a session is stuck on, if its latest hook event is one.
/// Events older than `started_ms`, when its Claude Code started, are ignored.
/// Also gives the id of the subagent asking, when the event names one.
pub fn waiting(dir: &Path, session: &str, started_ms: u64) -> Option<(String, Option<String>)> {
    let path = event_path(dir, session);
    let modified = fs::metadata(&path).and_then(|m| m.modified()).ok()?;
    if modified < UNIX_EPOCH + Duration::from_millis(started_ms.saturating_sub(5000)) {
        return None;
    }
    let event: Value = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
    let agent = event["agent_id"].as_str().map(str::to_string);
    blocking_prompt(&event).map(|prompt| (prompt, agent))
}

/// Any later event (a tool finishing, the turn ending, a new prompt) replaces
/// the file, so only the kind of the latest event matters.
fn blocking_prompt(event: &Value) -> Option<String> {
    if event["hook_event_name"].as_str() != Some("Notification") {
        return None;
    }
    let message = event["message"].as_str().unwrap_or_default();
    let blocking = match event["notification_type"].as_str() {
        Some(kind) => matches!(
            kind,
            "permission_prompt" | "elicitation_dialog" | "agent_needs_input"
        ),
        // Older versions send only the text.
        None => message.contains("permission") || message.contains("needs your"),
    };
    blocking.then(|| {
        if message.is_empty() {
            "Waiting for your answer".to_string()
        } else {
            message.to_string()
        }
    })
}

/// The context window size Claude Code reported in the session's latest hook event.
pub fn context_window(dir: &Path, session: &str) -> Option<u64> {
    let event: Value = serde_json::from_slice(&fs::read(event_path(dir, session)).ok()?).ok()?;
    event["context_window"]["context_window_size"].as_u64()
}

pub fn clear(dir: &Path, session: &str) {
    let _ = fs::remove_file(event_path(dir, session));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_pending_prompt_counts() {
        let permission = json!({"hook_event_name": "Notification", "notification_type": "permission_prompt", "message": "Claude needs your permission to use Bash"});
        assert_eq!(
            blocking_prompt(&permission).as_deref(),
            Some("Claude needs your permission to use Bash")
        );
        let idle = json!({"hook_event_name": "Notification", "notification_type": "idle_prompt", "message": "Claude is waiting for your input"});
        assert_eq!(blocking_prompt(&idle), None);
        let untyped = json!({"hook_event_name": "Notification", "message": "Claude needs your permission to use Edit"});
        assert!(blocking_prompt(&untyped).is_some());
        assert_eq!(
            blocking_prompt(&json!({"hook_event_name": "PostToolUse"})),
            None
        );
    }
}
