//! What went on in a worker's run, read from its Claude Code transcript: the
//! detours its final message leaves out. Evidence for the coordinator to turn
//! into lessons.

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// How many of each kind of event are listed.
const LISTED: usize = 8;

#[derive(Debug, Default, PartialEq)]
pub struct Review {
    /// Prompts typed after the task: someone stepping in, or a follow-up.
    pub follow_ups: Vec<String>,
    /// Times the person stopped it mid-turn.
    pub interruptions: u32,
    /// Tool calls the person declined, as a short description.
    pub declined: Vec<String>,
    /// Failed tool calls with how often each failed, most frequent first.
    pub failures: Vec<(String, u32)>,
    pub tool_calls: u32,
    pub subagents: u32,
    pub seconds: Option<u64>,
    pub output_tokens: u64,
    /// The largest context any request carried.
    pub peak_context: u64,
}

/// The transcript of `conversation`, wherever under `claude_dir` it is.
pub fn transcript(claude_dir: &Path, conversation: &str) -> Option<PathBuf> {
    let file = format!("{conversation}.jsonl");
    std::fs::read_dir(claude_dir.join("projects"))
        .ok()?
        .flatten()
        .map(|entry| entry.path().join(&file))
        .find(|path| path.is_file())
}

fn shorten(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= max {
        return line;
    }
    let cut: String = line.chars().take(max - 1).collect();
    format!("{cut}…")
}

/// A tool call in a few words: the command, file or pattern it was given.
fn describe(name: &str, input: &Value) -> String {
    let detail = ["command", "file_path", "pattern", "url", "description", "prompt"]
        .iter()
        .find_map(|key| input.get(key).and_then(Value::as_str));
    match detail {
        Some(detail) => format!("{name}: {}", shorten(detail, 90)),
        None => name.to_string(),
    }
}

/// Seconds since 1970 of an ISO time like `2026-12-21T10:00:00.000Z`.
fn seconds(stamp: &str) -> Option<u64> {
    let num = |range: std::ops::Range<usize>| stamp.get(range)?.parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, min, s) = (num(11..13)?, num(14..16)?, num(17..19)?);
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(days * 86_400 + h * 3600 + min * 60 + s).ok()
}

fn result_text(block: &Value) -> String {
    match block.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub fn review(text: &str) -> Review {
    let mut out = Review::default();
    let mut calls: HashMap<String, String> = HashMap::new();
    let mut failed: Vec<(String, u32)> = Vec::new();
    let mut requests = HashSet::new();
    let mut prompts = 0;
    let (mut first, mut last) = (None, None);

    for line in text.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let kind = entry.get("type").and_then(Value::as_str).unwrap_or_default();
        if !matches!(kind, "user" | "assistant") || entry["isSidechain"] == true {
            continue;
        }
        if let Some(at) = entry.get("timestamp").and_then(Value::as_str).and_then(seconds) {
            first.get_or_insert(at);
            last = Some(at);
        }
        let message = &entry["message"];
        if kind == "assistant" {
            // One request is written as several lines, each repeating its usage.
            let id = entry.get("requestId").and_then(Value::as_str).unwrap_or_default();
            if id.is_empty() || requests.insert(id.to_string()) {
                let usage = &message["usage"];
                let count = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
                out.output_tokens += count("output_tokens");
                let context = count("input_tokens")
                    + count("cache_read_input_tokens")
                    + count("cache_creation_input_tokens");
                out.peak_context = out.peak_context.max(context);
            }
            for block in message["content"].as_array().into_iter().flatten() {
                if block["type"] != "tool_use" {
                    continue;
                }
                let name = block["name"].as_str().unwrap_or("tool");
                out.tool_calls += 1;
                if matches!(name, "Agent" | "Task") {
                    out.subagents += 1;
                }
                if let Some(id) = block["id"].as_str() {
                    calls.insert(id.to_string(), describe(name, &block["input"]));
                }
            }
            continue;
        }
        match &message["content"] {
            Value::String(prompt) => {
                if entry["isMeta"] == true {
                    continue;
                }
                if prompt.starts_with("[Request interrupted") {
                    out.interruptions += 1;
                } else if !prompt.trim_start().starts_with('<')
                    && entry["isCompactSummary"] != true
                    && !prompt.starts_with("This session is being continued from a previous conversation")
                {
                    prompts += 1;
                    // The first prompt is the task itself.
                    if prompts > 1 {
                        out.follow_ups.push(shorten(prompt, 160));
                    }
                }
            }
            Value::Array(blocks) => {
                for block in blocks {
                    if block["type"] == "text" {
                        let text = block["text"].as_str().unwrap_or_default();
                        if text.starts_with("[Request interrupted") {
                            out.interruptions += 1;
                        }
                        continue;
                    }
                    if block["type"] != "tool_result" || block["is_error"] != true {
                        continue;
                    }
                    let call = block["tool_use_id"]
                        .as_str()
                        .and_then(|id| calls.get(id))
                        .cloned()
                        .unwrap_or_else(|| "a tool call".into());
                    let result = result_text(block);
                    if result.contains("doesn't want to proceed")
                        || result.contains("user rejected")
                        || result.contains("was rejected")
                    {
                        out.declined.push(call);
                    } else if let Some(known) = failed.iter_mut().find(|(c, _)| *c == call) {
                        known.1 += 1;
                    } else {
                        failed.push((call, 1));
                    }
                }
            }
            _ => {}
        }
    }
    // Stable, so equally frequent failures stay in the order they happened.
    failed.sort_by(|a, b| b.1.cmp(&a.1));
    out.failures = failed;
    out.seconds = first.zip(last).map(|(a, b)| b.saturating_sub(a));
    out
}

fn list(out: &mut String, items: &[String]) {
    for item in items.iter().take(LISTED) {
        out.push_str(&format!("  - {item}\n"));
    }
    if items.len() > LISTED {
        out.push_str(&format!("  - … and {} more\n", items.len() - LISTED));
    }
}

fn thousands(n: u64) -> String {
    if n >= 1000 {
        format!("{}k", (n + 500) / 1000)
    } else {
        n.to_string()
    }
}

pub fn render(review: &Review) -> String {
    let mut out = String::new();
    let plural = |n: usize, one: &str, many: &str| {
        format!("{n} {}", if n == 1 { one } else { many })
    };
    out.push_str(&format!(
        "{} after the task (typed by the person, or sent with `paddock send`)\n",
        plural(review.follow_ups.len(), "prompt", "prompts")
    ));
    list(&mut out, &review.follow_ups);
    if review.interruptions > 0 {
        out.push_str(&format!(
            "{} by the person\n",
            plural(review.interruptions as usize, "interruption", "interruptions")
        ));
    }
    if !review.declined.is_empty() {
        out.push_str(&format!(
            "{} declined by the person\n",
            plural(review.declined.len(), "action", "actions")
        ));
        list(&mut out, &review.declined);
    }
    let total: u32 = review.failures.iter().map(|(_, n)| n).sum();
    out.push_str(&format!(
        "{} of {} failed\n",
        plural(total as usize, "tool call", "tool calls"),
        review.tool_calls
    ));
    let failures: Vec<String> = review
        .failures
        .iter()
        .map(|(call, n)| if *n > 1 { format!("{n}× {call}") } else { call.clone() })
        .collect();
    list(&mut out, &failures);
    if review.subagents > 0 {
        out.push_str(&format!("{} started\n", plural(review.subagents as usize, "subagent", "subagents")));
    }
    let time = match review.seconds {
        Some(s) if s >= 3600 => format!("{} h {} min", s / 3600, s % 3600 / 60),
        Some(s) if s >= 60 => format!("{} min", s / 60),
        Some(s) => format!("{s} s"),
        None => "unknown time".into(),
    };
    out.push_str(&format!(
        "{time}, {} output tokens, context peaked at {} tokens\n",
        thousands(review.output_tokens),
        thousands(review.peak_context)
    ));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_is_summed_up_from_its_transcript() {
        let lines = [
            r#"{"type":"mode","mode":"x"}"#,
            r#"{"type":"user","timestamp":"2026-12-21T10:00:00.000Z","message":{"content":"Do the work."}}"#,
            r#"{"type":"assistant","timestamp":"2026-12-21T10:00:05.000Z","requestId":"r1","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":990,"output_tokens":100},"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"make test"}}]}}"#,
            r#"{"type":"assistant","timestamp":"2026-12-21T10:00:05.000Z","requestId":"r1","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":990,"output_tokens":100},"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"git push"}}]}}"#,
            r#"{"type":"user","timestamp":"2026-12-21T10:01:00.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"Exit code 2"},{"type":"tool_result","tool_use_id":"t2","is_error":true,"content":"The user doesn't want to proceed with this tool use."}]}}"#,
            r#"{"type":"assistant","timestamp":"2026-12-21T10:01:10.000Z","requestId":"r2","message":{"usage":{"input_tokens":2000,"output_tokens":50},"content":[{"type":"tool_use","id":"t3","name":"Bash","input":{"command":"make test"}},{"type":"tool_use","id":"t4","name":"Agent","input":{"description":"look around"}}]}}"#,
            r#"{"type":"user","timestamp":"2026-12-21T10:02:00.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t3","is_error":true,"content":[{"type":"text","text":"Exit code 2"}]},{"type":"tool_result","tool_use_id":"t4","content":"fine"}]}}"#,
            r#"{"type":"user","timestamp":"2026-12-21T10:02:30.000Z","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#,
            r#"{"type":"user","timestamp":"2026-12-21T10:03:00.000Z","message":{"content":"just run make test-unit"}}"#,
            r#"{"type":"user","isMeta":true,"timestamp":"2026-12-21T10:03:01.000Z","message":{"content":"a skill's text"}}"#,
            r#"{"type":"user","timestamp":"2026-12-21T10:03:02.000Z","message":{"content":"<task-notification>done</task-notification>"}}"#,
            r#"{"type":"user","isSidechain":true,"timestamp":"2026-12-21T11:00:00.000Z","message":{"content":"a subagent's prompt"}}"#,
            r#"{"type":"assistant","timestamp":"2026-12-21T10:41:00.000Z","requestId":"r3","message":{"usage":{"input_tokens":1,"output_tokens":7},"content":[{"type":"text","text":"Done."}]}}"#,
            "not json",
        ];
        let seen = review(&lines.join("\n"));
        assert_eq!(seen.follow_ups, ["just run make test-unit"]);
        assert_eq!(seen.interruptions, 1);
        assert_eq!(seen.declined, ["Bash: git push"]);
        assert_eq!(seen.failures, [("Bash: make test".to_string(), 2)]);
        assert_eq!(seen.tool_calls, 4);
        assert_eq!(seen.subagents, 1);
        assert_eq!(seen.seconds, Some(41 * 60));
        assert_eq!(seen.output_tokens, 157);
        assert_eq!(seen.peak_context, 2000);

        let text = render(&seen);
        assert!(text.contains("1 prompt after the task"), "{text}");
        assert!(text.contains("  - just run make test-unit"), "{text}");
        assert!(text.contains("1 action declined by the person"), "{text}");
        assert!(text.contains("2 tool calls of 4 failed"), "{text}");
        assert!(text.contains("  - 2× Bash: make test"), "{text}");
        assert!(text.contains("41 min, 157 output tokens, context peaked at 2k tokens"), "{text}");
    }

    #[test]
    fn times_are_read_across_a_month_boundary() {
        let a = seconds("2026-02-28T23:59:50.000Z").unwrap();
        let b = seconds("2026-03-01T00:00:10.000Z").unwrap();
        assert_eq!(b - a, 20);
        assert_eq!(seconds("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(seconds("nonsense"), None);
    }
}
