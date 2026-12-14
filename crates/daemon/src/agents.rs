//! Follows Claude Code's transcript files to see what a conversation and its
//! subagents are doing.
//!
//! Layout, relative to the Claude config directory:
//!   projects/<project>/<session>.jsonl                          main transcript
//!   projects/<project>/<session>/subagents/agent-<id>.jsonl     one per subagent
//!   projects/<project>/<session>/subagents/agent-<id>.meta.json its type and task
//!
//! None of this is a documented interface, so everything is read defensively.

use paddock_proto::{AgentInfo, FeedEntry, ServerMsg};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// How much of an existing main transcript is read to find the latest activity.
const TAIL_START: u64 = 256 * 1024;
/// Most bytes taken from one file per poll.
const MAX_READ: u64 = 8 * 1024 * 1024;
/// How often a followed transcript is checked for new lines.
const FOLLOW_POLL: Duration = Duration::from_millis(300);
/// A background agent silent for this long is taken to be dead.
const STALE: Duration = Duration::from_secs(30 * 60);

/// Reads a growing file, handing out only complete lines.
struct Lines {
    path: PathBuf,
    offset: u64,
    partial: Vec<u8>,
    /// Set when reading started mid-file, where the first line is cut off.
    skip_line: bool,
}

/// What one read produced.
struct Batch {
    /// The file shrank, so reading started again from the top.
    replaced: bool,
    /// Zero or more whole lines, each ending in a newline.
    data: Vec<u8>,
}

impl Batch {
    fn lines(&self) -> impl Iterator<Item = &[u8]> {
        self.data
            .split(|&b| b == b'\n')
            .filter(|line| !line.is_empty())
    }
}

impl Lines {
    fn open(path: PathBuf, from_end: bool) -> Lines {
        let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let offset = if from_end {
            len.saturating_sub(TAIL_START)
        } else {
            0
        };
        Lines {
            path,
            offset,
            partial: Vec::new(),
            skip_line: offset > 0,
        }
    }

    fn read(&mut self) -> Batch {
        let mut batch = Batch {
            replaced: false,
            data: Vec::new(),
        };
        let Ok(mut file) = File::open(&self.path) else {
            return batch;
        };
        let len = file.metadata().map(|m| m.len()).unwrap_or(0);
        if len < self.offset {
            *self = Lines::open(self.path.clone(), false);
            batch.replaced = true;
        }
        if len == self.offset || file.seek(SeekFrom::Start(self.offset)).is_err() {
            return batch;
        }
        let mut chunk = Vec::new();
        if file.take(MAX_READ).read_to_end(&mut chunk).is_err() {
            return batch;
        }
        self.offset += chunk.len() as u64;

        let mut data = std::mem::take(&mut self.partial);
        data.extend(chunk);
        let complete = data
            .iter()
            .rposition(|&b| b == b'\n')
            .map_or(0, |end| end + 1);
        self.partial = data.split_off(complete);
        if self.skip_line && complete > 0 {
            self.skip_line = false;
            let first = data
                .iter()
                .position(|&b| b == b'\n')
                .map_or(0, |end| end + 1);
            data.drain(..first);
        }
        batch.data = data;
        batch
    }
}

/// Running summary of one transcript: what it is doing and whether it is done.
struct Tail {
    lines: Lines,
    tools: u32,
    activity: Option<String>,
    /// The last turn ended and nothing has been asked since.
    finished: bool,
    first_timestamp: Option<String>,
    /// Model, effort and context size as of the latest reply.
    model: Option<String>,
    effort: Option<String>,
    context_tokens: Option<u64>,
    /// The latest thing the agent said, in full.
    report: Option<String>,
}

impl Tail {
    fn open(path: PathBuf, from_end: bool) -> Tail {
        Tail {
            lines: Lines::open(path, from_end),
            tools: 0,
            activity: None,
            finished: false,
            first_timestamp: None,
            model: None,
            effort: None,
            context_tokens: None,
            report: None,
        }
    }

    fn poll(&mut self) {
        let batch = self.lines.read();
        if batch.replaced {
            *self = Tail {
                lines: Lines::open(self.lines.path.clone(), false),
                ..Tail::open(PathBuf::new(), false)
            };
            return;
        }
        for line in batch.lines() {
            self.line(line);
        }
    }

    fn line(&mut self, line: &[u8]) {
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        if self.first_timestamp.is_none() {
            self.first_timestamp = entry["timestamp"].as_str().map(str::to_string);
        }
        match entry["type"].as_str() {
            Some("assistant") => {
                let message = &entry["message"];
                // Replies that Claude Code writes itself carry a placeholder model and no usage.
                if let Some(model) = message["model"].as_str().filter(|m| !m.starts_with('<')) {
                    self.model = Some(model.to_string());
                    let usage = &message["usage"];
                    let tokens = |key: &str| usage[key].as_u64().unwrap_or(0);
                    // What was sent, plus the reply that now sits in the context too.
                    let total = tokens("input_tokens")
                        + tokens("cache_read_input_tokens")
                        + tokens("cache_creation_input_tokens")
                        + tokens("output_tokens");
                    if total > 0 {
                        self.context_tokens = Some(total);
                    }
                    if let Some(effort) = entry["effort"].as_str() {
                        self.effort = Some(effort.to_string());
                    }
                }
                for block in message["content"].as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("tool_use") => {
                            self.tools += 1;
                            self.activity = Some(describe_tool(block));
                        }
                        Some("text") => {
                            let text = block["text"].as_str().unwrap_or_default();
                            if let Some(line) = text.lines().find(|l| !l.trim().is_empty()) {
                                self.activity = Some(clip(line));
                                self.report = Some(clip_to(text.trim(), 20_000));
                            }
                        }
                        _ => {}
                    }
                }
                self.finished = matches!(
                    message["stop_reason"].as_str(),
                    Some("end_turn" | "stop_sequence" | "max_tokens" | "refusal")
                );
            }
            // A prompt or a tool result: the agent has more to do.
            Some("user") => self.finished = false,
            _ => {}
        }
    }
}

/// "Bash: Run the tests" from a tool_use block.
fn describe_tool(block: &Value) -> String {
    let name = block["name"].as_str().unwrap_or("tool");
    let input = &block["input"];
    // Most telling first: a search is its pattern, not the directory searched.
    const KEYS: [&str; 9] = [
        "description",
        "command",
        "file_path",
        "pattern",
        "query",
        "url",
        "skill",
        "path",
        "prompt",
    ];
    let detail = KEYS
        .iter()
        .find_map(|key| input[*key].as_str())
        .or_else(|| input.as_object()?.values().find_map(|v| v.as_str()));
    match detail {
        Some(detail) => clip(&format!("{name}: {detail}")),
        None => name.to_string(),
    }
}

/// First line, at most 120 characters.
fn clip(text: &str) -> String {
    let line = text.trim().lines().next().unwrap_or_default();
    match line.char_indices().nth(120) {
        Some((cut, _)) => format!("{}…", &line[..cut]),
        None => line.to_string(),
    }
}

/// Keeps long tool input and output readable in the feed.
fn clip_long(text: &str) -> String {
    clip_to(text, 6000)
}

fn clip_to(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((cut, _)) => {
            let rest = text[cut..].chars().count();
            format!("{}\n… ({rest} more characters)", &text[..cut])
        }
        None => text.to_string(),
    }
}

/// The text of a message or tool result, which is a string or a list of blocks.
fn block_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| match block["type"].as_str() {
                Some("text") => block["text"].as_str().map(str::to_string),
                Some("image") => Some("[image]".to_string()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// Tool input as `key: value` lines, which reads better than raw JSON.
fn tool_input(input: &Value) -> String {
    let Some(fields) = input.as_object() else {
        return String::new();
    };
    let lines: Vec<String> = fields
        .iter()
        .map(|(key, value)| match value {
            Value::String(text) => format!("{key}: {text}"),
            other => format!("{key}: {other}"),
        })
        .collect();
    clip_long(&lines.join("\n"))
}

/// Turns one transcript line into the entries a person would want to read.
fn feed_entries(line: &[u8], out: &mut Vec<FeedEntry>) {
    let Ok(entry) = serde_json::from_slice::<Value>(line) else {
        return;
    };
    let time = entry["timestamp"].as_str().map(str::to_string);
    let content = &entry["message"]["content"];
    match entry["type"].as_str() {
        Some("assistant") => {
            for block in content.as_array().into_iter().flatten() {
                match block["type"].as_str() {
                    Some("text") => {
                        let text = block["text"].as_str().unwrap_or_default();
                        if !text.trim().is_empty() {
                            out.push(FeedEntry::Text {
                                text: clip_long(text),
                                time: time.clone(),
                            });
                        }
                    }
                    Some("tool_use") => out.push(FeedEntry::Tool {
                        id: block["id"].as_str().unwrap_or_default().to_string(),
                        name: block["name"].as_str().unwrap_or("tool").to_string(),
                        summary: describe_tool(block),
                        input: tool_input(&block["input"]),
                        time: time.clone(),
                    }),
                    _ => {}
                }
            }
        }
        Some("user") => {
            let results: Vec<&Value> = content
                .as_array()
                .into_iter()
                .flatten()
                .filter(|block| block["type"].as_str() == Some("tool_result"))
                .collect();
            for block in &results {
                out.push(FeedEntry::Result {
                    id: block["tool_use_id"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                    text: clip_long(&block_text(&block["content"])),
                    error: block["is_error"].as_bool().unwrap_or(false),
                });
            }
            if results.is_empty() {
                let text = block_text(content);
                if !text.trim().is_empty() {
                    out.push(FeedEntry::Prompt {
                        text: clip_long(&text),
                        time,
                    });
                }
            }
        }
        _ => {}
    }
}

/// Where a subagent's transcript lives, if that conversation and agent exist.
pub fn agent_transcript(root: &Path, session: &str, agent: &str) -> Option<PathBuf> {
    // The agent id comes from a client and goes into a path.
    let safe = !agent.is_empty()
        && agent.len() <= 64
        && agent
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !safe {
        return None;
    }
    let path = find_project(root, session)?
        .join(session)
        .join("subagents")
        .join(format!("agent-{agent}.jsonl"));
    path.is_file().then_some(path)
}

/// Streams a transcript as feed messages until `stop` is set or `send` fails.
/// The first message has `reset` set and carries everything written so far.
pub fn follow(path: PathBuf, stop: Arc<AtomicBool>, send: impl Fn(ServerMsg) -> bool) {
    let mut lines = Lines::open(path, false);
    let mut first = true;
    while !stop.load(Ordering::Relaxed) {
        let batch = lines.read();
        let mut entries = Vec::new();
        for line in batch.lines() {
            feed_entries(line, &mut entries);
        }
        let reset = first || batch.replaced;
        if (reset || !entries.is_empty()) && !send(ServerMsg::Feed { reset, entries }) {
            break;
        }
        first = false;
        if batch.data.is_empty() {
            thread::sleep(FOLLOW_POLL);
        }
    }
}

struct Agent {
    tail: Tail,
    meta_path: PathBuf,
    meta: Option<Meta>,
}

struct Meta {
    agent_type: Option<String>,
    description: Option<String>,
    depth: u32,
    background: bool,
    /// Claude Code marked the run as over: it reported back, or was stopped.
    finished: bool,
}

fn read_meta(path: &Path) -> Option<Meta> {
    let json: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let text = |key: &str| json[key].as_str().map(str::to_string);
    let depth = &json["spawnDepth"];
    Some(Meta {
        agent_type: text("agentType"),
        description: text("description"),
        depth: depth
            .as_u64()
            .or_else(|| depth.as_str()?.parse().ok())
            .unwrap_or(1) as u32,
        background: json["requestShape"].as_str() == Some("background"),
        finished: json["finished"].as_bool() == Some(true),
    })
}

#[derive(Default)]
struct Watch {
    /// `projects/<project>`, once the transcript has been found.
    project: Option<PathBuf>,
    main: Option<Tail>,
    agents: HashMap<String, Agent>,
}

/// What one conversation is doing right now.
#[derive(Default)]
pub struct Observed {
    pub activity: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub context_tokens: Option<u64>,
    /// The main agent's latest message, and whether its turn has ended.
    pub report: Option<String>,
    pub finished: bool,
    pub agents: Vec<AgentInfo>,
}

pub struct Watcher {
    root: PathBuf,
    watches: HashMap<String, Watch>,
}

impl Watcher {
    pub fn new(claude_dir: PathBuf) -> Watcher {
        Watcher {
            root: claude_dir,
            watches: HashMap::new(),
        }
    }

    /// Reads whatever is new for one conversation. `started_ms` is when its
    /// Claude Code process started: subagents from earlier runs are left out.
    pub fn observe(&mut self, session: &str, started_ms: u64, busy: bool) -> Observed {
        let watch = self.watches.entry(session.to_string()).or_default();
        if watch.project.is_none() {
            watch.project = find_project(&self.root, session);
        }
        let Some(project) = watch.project.clone() else {
            return Observed::default();
        };

        let main = watch
            .main
            .get_or_insert_with(|| Tail::open(project.join(format!("{session}.jsonl")), true));
        main.poll();
        let activity = if busy { main.activity.clone() } else { None };
        let (model, effort, context_tokens) =
            (main.model.clone(), main.effort.clone(), main.context_tokens);
        let (report, finished) = (main.report.clone(), main.finished);

        let dir = project.join(session).join("subagents");
        let started = UNIX_EPOCH + Duration::from_millis(started_ms.saturating_sub(5000));
        for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = entry.file_name();
            let Some(id) = name
                .to_str()
                .and_then(|n| n.strip_prefix("agent-"))
                .and_then(|n| n.strip_suffix(".jsonl"))
            else {
                continue;
            };
            if watch.agents.contains_key(id) {
                continue;
            }
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            if modified < started {
                continue;
            }
            let agent = Agent {
                tail: Tail::open(entry.path(), false),
                meta_path: dir.join(format!("agent-{id}.meta.json")),
                meta: None,
            };
            watch.agents.insert(id.to_string(), agent);
        }

        let now = SystemTime::now();
        let mut agents: Vec<(Option<String>, AgentInfo)> = watch
            .agents
            .iter_mut()
            .map(|(id, agent)| {
                agent.tail.poll();
                // Read every time: Claude Code marks the end of the run here.
                if let Some(meta) = read_meta(&agent.meta_path) {
                    agent.meta = Some(meta);
                }
                let meta = agent.meta.as_ref();
                let background = meta.is_some_and(|m| m.background);
                let quiet_for = fs::metadata(&agent.tail.lines.path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|modified| now.duration_since(modified).ok())
                    .unwrap_or_default();
                // An agent sent a new message after finishing writes to its
                // transcript again, later than the mark.
                let marked = meta.is_some_and(|m| m.finished) && {
                    let at = |path: &Path| fs::metadata(path).and_then(|m| m.modified()).ok();
                    match (at(&agent.meta_path), at(&agent.tail.lines.path)) {
                        (Some(mark), Some(last)) => {
                            last.duration_since(mark).unwrap_or_default() < Duration::from_secs(5)
                        }
                        _ => true,
                    }
                };
                let status = if agent.tail.finished || marked {
                    "done"
                } else if if background { quiet_for < STALE } else { busy } {
                    "running"
                } else {
                    // A foreground agent cannot outlive its parent's turn.
                    "stopped"
                };
                let info = AgentInfo {
                    id: id.clone(),
                    agent_type: meta.and_then(|m| m.agent_type.clone()),
                    description: meta.and_then(|m| m.description.clone()),
                    depth: meta.map_or(1, |m| m.depth),
                    status: status.to_string(),
                    activity: agent.tail.activity.clone(),
                    tools: agent.tail.tools,
                    model: agent.tail.model.clone(),
                    context_tokens: agent.tail.context_tokens,
                };
                (agent.tail.first_timestamp.clone(), info)
            })
            .collect();
        // ISO timestamps sort as text; the id breaks ties and orders the unstarted.
        agents.sort_by(|a, b| (&a.0, &a.1.id).cmp(&(&b.0, &b.1.id)));
        Observed {
            activity,
            model,
            effort,
            context_tokens,
            report,
            finished,
            agents: agents.into_iter().map(|(_, info)| info).collect(),
        }
    }

    /// Forgets conversations that are no longer running.
    pub fn retain(&mut self, active: &HashSet<String>) {
        self.watches.retain(|session, _| active.contains(session));
    }
}

/// The project directory holding this conversation's transcript.
fn find_project(root: &Path, session: &str) -> Option<PathBuf> {
    let file = format!("{session}.jsonl");
    fs::read_dir(root.join("projects"))
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|project| project.join(&file).is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn append(path: &Path, lines: &[&str]) {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        for line in lines {
            writeln!(f, "{line}").unwrap();
        }
    }

    #[test]
    fn follows_a_subagent_from_start_to_finish() {
        let root = std::env::temp_dir().join(format!("bu-agents-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let project = root.join("projects/-tmp-demo");
        let subagents = project.join("sess-1/subagents");
        fs::create_dir_all(&subagents).unwrap();

        append(
            &project.join("sess-1.jsonl"),
            &[
                r#"{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"content":[{"type":"tool_use","name":"Agent","input":{"description":"Audit the parser","prompt":"long"}}],"stop_reason":"tool_use"}}"#,
            ],
        );
        fs::write(
            subagents.join("agent-a1.meta.json"),
            r#"{"agentType":"Explore","description":"Audit the parser","spawnDepth":1}"#,
        )
        .unwrap();
        let transcript = subagents.join("agent-a1.jsonl");
        append(
            &transcript,
            &[
                r#"{"type":"user","timestamp":"2026-01-01T00:00:01Z","message":{"content":"go"}}"#,
                r#"{"type":"assistant","effort":"high","message":{"model":"claude-fable-5-2","usage":{"input_tokens":10,"cache_read_input_tokens":4000,"cache_creation_input_tokens":90,"output_tokens":100},"content":[{"type":"tool_use","name":"Bash","input":{"command":"cargo test","description":"Run the tests"}}],"stop_reason":"tool_use"}}"#,
            ],
        );

        let mut watcher = Watcher::new(root.clone());
        let seen = watcher.observe("sess-1", 0, true);
        assert_eq!(seen.activity.as_deref(), Some("Agent: Audit the parser"));
        assert_eq!(seen.agents.len(), 1);
        let agent = &seen.agents[0];
        assert_eq!(agent.agent_type.as_deref(), Some("Explore"));
        assert_eq!((agent.status.as_str(), agent.tools), ("running", 1));
        assert_eq!(agent.activity.as_deref(), Some("Bash: Run the tests"));
        assert_eq!(agent.model.as_deref(), Some("claude-fable-5-2"));
        assert_eq!(agent.context_tokens, Some(4200));

        // A line still being written is not acted on until it is complete.
        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .unwrap();
        write!(
            f,
            r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":"All "#
        )
        .unwrap();
        assert_eq!(
            watcher.observe("sess-1", 0, true).agents[0].status,
            "running"
        );
        writeln!(f, r#"good.\nDetails"}}],"stop_reason":"end_turn"}}}}"#).unwrap();
        let agent = &watcher.observe("sess-1", 0, true).agents[0];
        assert_eq!(
            (agent.status.as_str(), agent.activity.as_deref()),
            ("done", Some("All good."))
        );

        // Agents from before this run of Claude Code are not listed.
        let future = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
            + 60_000;
        let mut fresh = Watcher::new(root.clone());
        assert!(fresh.observe("sess-1", future, true).agents.is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn feed_shows_prompt_tools_results_and_text() {
        let lines = [
            r#"{"type":"user","timestamp":"t0","message":{"content":"Audit the parser"}}"#,
            r#"{"type":"assistant","timestamp":"t1","message":{"content":[{"type":"thinking","thinking":"hm"},{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"cargo test","description":"Run the tests"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","is_error":true,"content":[{"type":"text","text":"1 failed"}]}]}}"#,
            r#"{"type":"attachment","attachment":{}}"#,
            r#"{"type":"assistant","timestamp":"t2","message":{"content":[{"type":"text","text":"One test fails."}],"stop_reason":"end_turn"}}"#,
        ];
        let mut out = Vec::new();
        for line in lines {
            feed_entries(line.as_bytes(), &mut out);
        }
        let time = |t: &str| Some(t.to_string());
        assert_eq!(
            out,
            vec![
                FeedEntry::Prompt {
                    text: "Audit the parser".into(),
                    time: time("t0")
                },
                FeedEntry::Tool {
                    id: "tu1".into(),
                    name: "Bash".into(),
                    summary: "Bash: Run the tests".into(),
                    input: "command: cargo test\ndescription: Run the tests".into(),
                    time: time("t1"),
                },
                FeedEntry::Result {
                    id: "tu1".into(),
                    text: "1 failed".into(),
                    error: true
                },
                FeedEntry::Text {
                    text: "One test fails.".into(),
                    time: time("t2")
                },
            ]
        );
        assert!(clip_long(&"é".repeat(7000)).ends_with("(1000 more characters)"));
    }
}
