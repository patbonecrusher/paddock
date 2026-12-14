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

/// True when the terminal's latest output ends at Claude Code's question
/// whether to trust the folder. Claude Code has no session record and runs no
/// hooks at that point, so the screen is the only sign of it.
pub fn trust_prompt(tail: &[u8]) -> bool {
    // The dialog is drawn with cursor movements for spaces: compare without either.
    let mut text = String::new();
    let mut bytes = String::from_utf8_lossy(tail).into_owned().into_bytes().into_iter().peekable();
    while let Some(b) = bytes.next() {
        if b == 0x1b {
            match bytes.next() {
                // CSI: parameters, then one final byte.
                Some(b'[') => {
                    for c in bytes.by_ref() {
                        if (0x40..=0x7e).contains(&c) {
                            break;
                        }
                    }
                }
                // OSC: up to BEL or ESC.
                Some(b']') => {
                    for c in bytes.by_ref() {
                        if c == 0x07 || c == 0x1b {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if !b.is_ascii_whitespace() && b.is_ascii() {
            text.push(b.to_ascii_lowercase() as char);
        }
    }
    // Still the last thing on screen: little has been written since.
    text.rfind("itrustthisfolder")
        .is_some_and(|at| text.len() - at < 200)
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
    fn sees_the_trust_question_only_while_it_is_the_last_thing_shown() {
        // Words separated by cursor movements, as Claude Code draws it.
        let dialog = b"\x1b]0;claude\x07\x1b[2J\x1b[1mQuick\x1b[1Csafety\x1b[1Ccheck\x1b[0m\r\n\
            \x1b[36m\xe2\x9d\xaf\x1b[1CNo,\x1b[1Cexit\r\n\x1b[3CYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder\r\n\
            enter\x1b[1Cto\x1b[1Cconfirm\x1b[?25l";
        assert!(trust_prompt(dialog));
        assert!(!trust_prompt(b"$ cargo build\r\n   Compiling paddock\r\n"));
        // Accepted: Claude Code has drawn its own screen since.
        let mut later = dialog.to_vec();
        later.extend(std::iter::repeat_n(b"welcome back ".as_slice(), 40).flatten());
        assert!(!trust_prompt(&later));
    }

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
