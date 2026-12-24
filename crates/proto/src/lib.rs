//! Wire protocol between the daemon (which owns the PTYs) and its clients.
//!
//! Every frame is `u32 BE length | u8 tag | payload`. Tag 0 carries a JSON
//! control message, tag 1 carries raw terminal bytes.

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io::{self, Read, Write};
use std::path::PathBuf;

pub const MAX_FRAME: usize = 16 * 1024 * 1024;

/// Bumped whenever the messages change incompatibly. The daemon outlives the
/// app, so an app can meet a daemon from an older build.
pub const PROTOCOL: u32 = 6;

const TAG_CONTROL: u8 = 0;
const TAG_DATA: u8 = 1;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMsg {
    /// Ask for the session list now and again every time it changes.
    Watch,
    /// Add a session. Its shell starts on first attach.
    Create {
        cwd: Option<String>,
        /// Make it an extra terminal shown inside this session, not a session
        /// of its own.
        #[serde(default)]
        pane_of: Option<String>,
    },
    /// Kill a session's process and forget it.
    Close {
        session: String,
    },
    /// Attach to a session, starting (or restoring) its process if needed.
    /// The daemon answers with `Attached`, then the scrollback, then live output.
    Attach {
        session: String,
        cols: u16,
        rows: u16,
    },
    Resize {
        cols: u16,
        rows: u16,
    },
    /// Stop receiving output. The session keeps running.
    Detach,
    /// Stream one subagent's transcript as `Feed` messages. `session` is the
    /// terminal session whose Claude Code spawned it. Replaces any earlier
    /// follow on this connection.
    Follow {
        session: String,
        agent: String,
    },
    Unfollow,
    /// Start a worker: a new session running Claude Code on `task` right away.
    /// It is listed under `parent`. Answered with `Created`.
    Spawn {
        parent: Option<String>,
        cwd: Option<String>,
        name: Option<String>,
        task: String,
        /// Extra arguments for `claude`.
        claude_args: Vec<String>,
    },
    /// Type `text` into a running session and press Enter, as the user would.
    Input {
        session: String,
        text: String,
    },
    /// Ask how a session's Claude Code is doing. Answered with `Worker`.
    Status {
        session: String,
    },
    /// Replace the daemon in place with the binary at `daemon`, keeping every
    /// terminal open. On success the connection simply closes; the new daemon
    /// is listening on the same socket. An `Error` reply means nothing changed.
    /// Understood by daemons from 0.1.17, whatever their protocol number.
    Upgrade {
        daemon: String,
    },
    /// Give a session a name, a colour, or both. A field left out is left
    /// alone; an empty one is cleared. A name is trimmed and cut to
    /// `NAME_MAX` characters; a colour is one of `COLORS`. Nothing is
    /// answered unless it is refused, with `Error`; the session list follows.
    Describe {
        session: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        color: Option<String>,
    },
}

/// The colours a session can be given. What each looks like is the app's business.
pub const COLORS: [&str; 8] = [
    "red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink",
];
/// The longest name a session can be given, in characters.
pub const NAME_MAX: usize = 60;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    /// Sent first on every connection.
    Hello {
        protocol: u32,
        /// The daemon's release, e.g. "0.1.11". Empty from daemons older than that.
        #[serde(default)]
        version: String,
    },
    Sessions {
        sessions: Vec<SessionInfo>,
    },
    Created {
        session: String,
    },
    /// `started` is true when this attach is what launched the process.
    Attached {
        session: String,
        pid: Option<u32>,
        started: bool,
    },
    Exited {
        session: String,
        code: Option<u32>,
    },
    /// `state` is one of: `starting`, `working`, `blocked` (on a prompt, see
    /// `waiting`), `done` (turn finished, `report` is its last message),
    /// `exited` (Claude Code quit), `stopped` (not running), `gone`.
    Worker {
        session: String,
        state: String,
        report: Option<String>,
        waiting: Option<String>,
    },
    /// More of a followed transcript. `reset` means: discard what was shown.
    Feed {
        reset: bool,
        entries: Vec<FeedEntry>,
    },
    Error {
        message: String,
    },
}

/// One readable step of an agent's transcript.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FeedEntry {
    /// What the agent was asked.
    Prompt { text: String, time: Option<String> },
    /// What the agent said.
    Text { text: String, time: Option<String> },
    Tool {
        id: String,
        name: String,
        summary: String,
        input: String,
        time: Option<String>,
    },
    /// The outcome of the `Tool` entry with the same id.
    Result {
        id: String,
        text: String,
        error: bool,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct SessionInfo {
    pub id: String,
    pub cwd: String,
    /// The session that spawned this one as a worker, if it still exists.
    #[serde(default)]
    pub parent: Option<String>,
    /// Name given when it was spawned as a worker, in the app, or with
    /// `/rename` in its Claude Code.
    #[serde(default)]
    pub name: Option<String>,
    /// One of `COLORS`, when the user gave it one.
    #[serde(default)]
    pub color: Option<String>,
    /// Set for an extra terminal shown inside another session's view.
    #[serde(default)]
    pub pane_of: Option<String>,
    /// Git branch checked out where the session's shell is.
    #[serde(default)]
    pub branch: Option<String>,
    /// Top folder of the git repository the session is in. A worktree reports
    /// the repository it was made from.
    #[serde(default)]
    pub project: Option<String>,
    /// False for a session that is remembered but has no process yet.
    pub running: bool,
    pub pid: Option<u32>,
    /// Foreground program, when it is not the shell itself.
    pub command: Option<String>,
    /// Set while the session is stopped at a prompt that Claude Code shows
    /// before it has registered itself: its question whether to trust the folder.
    #[serde(default)]
    pub asking: Option<String>,
    /// Set while Claude Code is in the foreground, or due to be resumed.
    pub claude: Option<ClaudeInfo>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ClaudeInfo {
    pub session_id: String,
    pub name: Option<String>,
    /// As Claude Code reports it: `busy`, `idle` or `shell`.
    pub status: Option<String>,
    /// Set while Claude Code is blocked on a prompt (a permission request or a
    /// question): the text of that prompt. Needs the Paddock hook installed.
    #[serde(default)]
    pub waiting: Option<String>,
    /// The subagent that prompt comes from, when Claude Code says so.
    #[serde(default)]
    pub waiting_agent: Option<String>,
    /// Model of the latest reply, e.g. `claude-fable-5-2`.
    #[serde(default)]
    pub model: Option<String>,
    /// Tokens in the context as of the latest reply.
    #[serde(default)]
    pub context_tokens: Option<u64>,
    /// Size of the model's context window. Known once the Paddock hook has fired.
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub effort: Option<String>,
    /// What the main agent last did, while it is busy.
    #[serde(default)]
    pub activity: Option<String>,
    /// Subagents spawned since this Claude Code process started, oldest first.
    #[serde(default)]
    pub agents: Vec<AgentInfo>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct AgentInfo {
    pub id: String,
    pub agent_type: Option<String>,
    pub description: Option<String>,
    /// 1 for an agent spawned by the main one, 2 for one spawned by that, ...
    pub depth: u32,
    /// `running`, `done` or `stopped`.
    pub status: String,
    /// The latest tool call or line of text.
    pub activity: Option<String>,
    pub tools: u32,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub context_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Frame<M> {
    Control(M),
    Data(Vec<u8>),
}

pub fn write_control<W: Write, M: Serialize>(w: &mut W, msg: &M) -> io::Result<()> {
    let body = serde_json::to_vec(msg).map_err(io::Error::other)?;
    write_raw(w, TAG_CONTROL, &body)
}

pub fn write_data<W: Write>(w: &mut W, bytes: &[u8]) -> io::Result<()> {
    write_raw(w, TAG_DATA, bytes)
}

fn write_raw<W: Write>(w: &mut W, tag: u8, body: &[u8]) -> io::Result<()> {
    let len = body.len() + 1;
    if len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "frame too large",
        ));
    }
    let mut head = [0u8; 5];
    head[..4].copy_from_slice(&(len as u32).to_be_bytes());
    head[4] = tag;
    w.write_all(&head)?;
    w.write_all(body)?;
    w.flush()
}

/// Reads one frame. Returns `Ok(None)` when the peer closed the connection
/// cleanly between frames.
pub fn read_frame<R: Read, M: DeserializeOwned>(r: &mut R) -> io::Result<Option<Frame<M>>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "bad frame length",
        ));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    let tag = body.remove(0);
    match tag {
        TAG_CONTROL => serde_json::from_slice(&body)
            .map(|m| Some(Frame::Control(m)))
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e)),
        TAG_DATA => Ok(Some(Frame::Data(body))),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unknown frame tag",
        )),
    }
}

/// Directory holding the socket, the lock and the daemon log.
/// `PADDOCK_HOME` overrides the default of `~/.paddock`.
pub fn home_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("PADDOCK_HOME") {
        return PathBuf::from(dir);
    }
    let home = std::env::var_os("HOME").unwrap_or_else(|| "/tmp".into());
    PathBuf::from(home).join(".paddock")
}

pub fn socket_path() -> PathBuf {
    home_dir().join("daemon.sock")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let mut buf = Vec::new();
        let attach = ClientMsg::Attach {
            session: "ab12".into(),
            cols: 80,
            rows: 24,
        };
        write_control(&mut buf, &attach).unwrap();
        write_data(&mut buf, b"\x1b[31mhi").unwrap();

        let mut r = buf.as_slice();
        assert_eq!(
            read_frame::<_, ClientMsg>(&mut r).unwrap(),
            Some(Frame::Control(attach))
        );
        assert_eq!(
            read_frame::<_, ClientMsg>(&mut r).unwrap(),
            Some(Frame::Data(b"\x1b[31mhi".to_vec()))
        );
        assert_eq!(read_frame::<_, ClientMsg>(&mut r).unwrap(), None);
    }

    #[test]
    fn describe_tells_a_field_left_out_from_one_cleared() {
        let msg: ClientMsg =
            serde_json::from_str(r#"{"type":"describe","session":"ab12","color":""}"#).unwrap();
        assert_eq!(
            msg,
            ClientMsg::Describe {
                session: "ab12".into(),
                name: None,
                color: Some(String::new()),
            }
        );
    }

    #[test]
    fn a_session_from_an_older_daemon_has_no_colour() {
        let info: SessionInfo = serde_json::from_str(
            r#"{"id":"ab12","cwd":"/","running":false,"pid":null,"command":null,"claude":null}"#,
        )
        .unwrap();
        assert_eq!(info.color, None);
    }
}
