//! The daemon owns every PTY so that terminals outlive the UI. It also
//! remembers the session list on disk, so that after a reboot each session can
//! be started again in its directory with its history, and with its Claude
//! Code conversation resumed.

mod agents;
mod attention;
mod handoff;
mod probe;
mod pty;
mod scrollback;
mod store;

use paddock_proto::{
    COLORS, ClaudeInfo, ClientMsg, Frame, NAME_MAX, PROTOCOL, ServerMsg, SessionInfo, home_dir,
    read_frame, socket_path, write_control, write_data,
};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use pty::Pty;
use scrollback::Scrollback;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufReader, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, RawFd};
use std::os::unix::process::CommandExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use store::{Record, Store};

/// Frames a client may fall behind before it is disconnected.
const CLIENT_QUEUE: usize = 4096;
/// How often running sessions are checked for a new directory or foreground program.
const POLL: Duration = Duration::from_millis(1000);

enum Out {
    Control(ServerMsg),
    Data(Arc<[u8]>),
}

/// One connected client, as seen by whatever is sending to it.
struct Peer {
    id: u64,
    tx: SyncSender<Out>,
    stream: UnixStream,
}

struct State {
    pty: Pty,
    scrollback: Scrollback,
    clients: Vec<Peer>,
    exited: bool,
}

/// A session with a live process.
struct Session {
    id: String,
    pid: Option<u32>,
    state: Mutex<State>,
    /// Separate from `state`: a write can block when the child is not reading,
    /// and the output reader must still be able to take `state` meanwhile.
    writer: Mutex<fs::File>,
    /// Set once the process has been waited for: its id may then belong to another.
    reaped: AtomicBool,
}

/// What the poller last saw in a running session. Not persisted.
/// How much recent output is searched for Claude Code's trust question.
const TRUST_TAIL: usize = 8192;

#[derive(Default, Clone, PartialEq)]
struct Runtime {
    command: Option<String>,
    claude: Option<ClaudeInfo>,
    /// Claude Code's latest message and whether its turn has ended. Kept out
    /// of `ClaudeInfo` so that it is not broadcast with every session list.
    report: Option<String>,
    finished: bool,
    /// Claude Code has been seen here at some point since the session started.
    seen_claude: bool,
    branch: Option<String>,
    /// The name the user gave the conversation in Claude Code, if they did.
    chosen_name: Option<String>,
    /// A prompt on screen from a Claude Code that has not registered yet.
    asking: Option<String>,
}

struct Inner {
    store: Store,
    live: HashMap<String, Arc<Session>>,
    runtime: HashMap<String, Runtime>,
    /// Sessions that were just sent input and have not started on it yet.
    /// Until they do, their last finished turn is not the answer to it.
    awaiting: HashMap<String, Instant>,
    watchers: Vec<Peer>,
}

/// Lock order: `inner` may be held while taking a session's `state`, never
/// the other way round.
struct Daemon {
    dir: PathBuf,
    inner: Mutex<Inner>,
    /// The listening socket and the held lock file, to pass on to a daemon
    /// that replaces this one in place.
    listener: RawFd,
    lock: RawFd,
}

impl Daemon {
    fn scrollback_path(&self, id: &str) -> PathBuf {
        self.dir.join("scrollback").join(format!("{id}.log"))
    }

    /// Directory put on each session's PATH; holds the `paddock` command.
    fn bin_dir(&self) -> PathBuf {
        self.dir.join("bin")
    }
}

/// Makes `paddock`, which is built next to this binary, reachable from sessions.
fn link_cli(bin_dir: &Path) {
    let Some(cli) = std::env::current_exe()
        .ok()
        .map(|exe| exe.with_file_name("paddock"))
    else {
        return;
    };
    if !cli.exists() || fs::create_dir_all(bin_dir).is_err() {
        return;
    }
    let link = bin_dir.join("paddock");
    let _ = fs::remove_file(&link);
    let _ = std::os::unix::fs::symlink(cli, link);
}

impl Inner {
    fn infos(&self) -> Vec<SessionInfo> {
        self.store
            .records
            .iter()
            .map(|r| {
                let live = self.live.get(&r.id);
                let runtime = self.runtime.get(&r.id).cloned().unwrap_or_default();
                // A stopped session still advertises the conversation it will resume.
                let pending = || {
                    let session_id = r.claude_session.clone()?;
                    Some(ClaudeInfo {
                        session_id,
                        name: None,
                        status: None,
                        waiting: None,
                        waiting_agent: None,
                        model: None,
                        context_tokens: None,
                        context_window: None,
                        effort: None,
                        activity: None,
                        agents: Vec::new(),
                    })
                };
                SessionInfo {
                    id: r.id.clone(),
                    // A worker started from an extra terminal belongs to the
                    // session that terminal is shown in.
                    parent: r
                        .parent
                        .as_ref()
                        .and_then(|p| self.store.get(p))
                        .map(|p| p.pane_of.clone().unwrap_or_else(|| p.id.clone())),
                    pane_of: r.pane_of.clone().filter(|p| self.store.get(p).is_some()),
                    name: r.name.clone(),
                    color: r.color.clone(),
                    branch: runtime.branch.clone(),
                    project: probe::git_project(&r.cwd),
                    cwd: r.cwd.clone(),
                    running: live.is_some(),
                    pid: live.and_then(|s| s.pid),
                    command: runtime.command,
                    asking: runtime.asking.filter(|_| live.is_some()),
                    claude: if live.is_some() {
                        runtime.claude
                    } else {
                        pending()
                    },
                }
            })
            .collect()
    }

    fn broadcast(&mut self) {
        let sessions = self.infos();
        self.watchers.retain(|w| {
            let msg = ServerMsg::Sessions {
                sessions: sessions.clone(),
            };
            let ok = w.tx.try_send(Out::Control(msg)).is_ok();
            if !ok {
                let _ = w.stream.shutdown(Shutdown::Both);
            }
            ok
        });
    }
}

/// Exit at once on a termination signal. At shutdown the shells die right
/// after us, and those deaths must not be recorded as the user closing them.
extern "C" fn on_terminate(_: libc::c_int) {
    unsafe { libc::_exit(0) }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Asked by a daemon about to hand over to us: could we take this?
    if let [flag, file] = args.as_slice()
        && flag == "--check-handoff"
    {
        std::process::exit(match handoff::read(Path::new(file)) {
            Ok(_) => 0,
            Err(e) => {
                eprintln!("paddock-daemon: {e}");
                1
            }
        });
    }
    // Started in place of a running daemon, with its terminals still open.
    let adopted = match args.as_slice() {
        [flag, file] if flag == "--adopt" => {
            let read = handoff::read(Path::new(file));
            let _ = fs::remove_file(file);
            Some(read.expect("read the handoff that was checked"))
        }
        _ => None,
    };

    let dir = home_dir();
    fs::create_dir_all(&dir).expect("create data directory");
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));

    let sock = socket_path();
    let (lock, listener) = match &adopted {
        // Both came with us through `exec`: the lock is still held, and
        // clients that connect meanwhile are waiting in the socket's queue.
        Some(handoff) => {
            let _ = pty::set_cloexec(handoff.lock, true);
            let _ = pty::set_cloexec(handoff.listener, true);
            (handoff.lock, unsafe { UnixListener::from_raw_fd(handoff.listener) })
        }
        None => {
            // One daemon per data directory. The lock is released when we exit.
            let lock = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(dir.join("daemon.lock"))
                .expect("open lock file");
            if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                eprintln!("paddock-daemon: already running");
                return;
            }
            let _ = fs::remove_file(&sock);
            let listener = UnixListener::bind(&sock).expect("bind socket");
            let _ = fs::set_permissions(&sock, fs::Permissions::from_mode(0o600));
            (lock.into_raw_fd(), listener)
        }
    };
    unsafe {
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        let handler = on_terminate as extern "C" fn(libc::c_int) as libc::sighandler_t;
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }

    let store = Store::load(&dir);
    eprintln!(
        "paddock-daemon {}: listening on {}, {} remembered session(s){}",
        env!("CARGO_PKG_VERSION"),
        sock.display(),
        store.records.len(),
        match &adopted {
            Some(handoff) => format!(", taking over {} running", handoff.sessions.len()),
            None => String::new(),
        }
    );
    let daemon = Arc::new(Daemon {
        listener: listener.as_raw_fd(),
        lock,
        dir,
        inner: Mutex::new(Inner {
            store,
            live: HashMap::new(),
            runtime: HashMap::new(),
            awaiting: HashMap::new(),
            watchers: Vec::new(),
        }),
    });

    link_cli(&daemon.bin_dir());

    for entry in adopted.iter().flat_map(|handoff| &handoff.sessions) {
        adopt_session(&daemon, entry);
    }

    // A first run starts with one session, so the UI never opens onto nothing.
    if daemon.inner.lock().unwrap().store.fresh {
        create(&daemon, None);
    }

    let poller = daemon.clone();
    thread::spawn(move || {
        let mut watcher = agents::Watcher::new(probe::claude_dir());
        loop {
            thread::sleep(POLL);
            poll(&poller, &mut watcher);
        }
    });

    let next_id = AtomicU64::new(1);
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let daemon = daemon.clone();
                let id = next_id.fetch_add(1, Ordering::Relaxed);
                thread::spawn(move || handle_client(stream, daemon, id));
            }
            Err(e) => eprintln!("paddock-daemon: accept failed: {e}"),
        }
    }
}

fn handle_client(stream: UnixStream, daemon: Arc<Daemon>, id: u64) {
    let (Ok(mut out_stream), Ok(in_stream)) = (stream.try_clone(), stream.try_clone()) else {
        return;
    };
    let (tx, rx) = sync_channel::<Out>(CLIENT_QUEUE);

    // All output to this client goes through one thread so frames never interleave.
    thread::spawn(move || {
        for out in rx {
            let sent = match out {
                Out::Control(msg) => write_control(&mut out_stream, &msg),
                Out::Data(bytes) => write_data(&mut out_stream, &bytes),
            };
            if sent.is_err() {
                break;
            }
        }
        let _ = out_stream.shutdown(Shutdown::Both);
    });

    let peer = || {
        stream.try_clone().map(|stream| Peer {
            id,
            tx: tx.clone(),
            stream,
        })
    };
    let reply = |msg: ServerMsg| {
        let _ = tx.try_send(Out::Control(msg));
    };
    reply(ServerMsg::Hello {
        protocol: PROTOCOL,
        version: env!("CARGO_PKG_VERSION").into(),
    });

    let mut reader = BufReader::new(in_stream);
    let mut current: Option<Arc<Session>> = None;
    // Stop flag of this connection's transcript follower, if one is running.
    let mut following = Arc::new(AtomicBool::new(true));
    loop {
        match read_frame::<_, ClientMsg>(&mut reader) {
            Ok(Some(Frame::Control(ClientMsg::Watch))) => {
                let Ok(peer) = peer() else { break };
                let mut inner = daemon.inner.lock().unwrap();
                reply(ServerMsg::Sessions {
                    sessions: inner.infos(),
                });
                inner.watchers.retain(|w| w.id != id);
                inner.watchers.push(peer);
            }
            Ok(Some(Frame::Control(ClientMsg::Create { cwd, pane_of }))) => {
                let session = remember(&daemon, cwd, None, None, None, Vec::new(), pane_of);
                reply(ServerMsg::Created { session });
            }
            Ok(Some(Frame::Control(ClientMsg::Close { session }))) => close(&daemon, &session),
            Ok(Some(Frame::Control(ClientMsg::Attach {
                session,
                cols,
                rows,
            }))) => {
                detach(current.take(), id);
                let Ok(peer) = peer() else { break };
                match attach(&daemon, &session, cols, rows, peer) {
                    Ok(s) => current = Some(s),
                    Err(message) => reply(ServerMsg::Error { message }),
                }
            }
            Ok(Some(Frame::Control(ClientMsg::Resize { cols, rows }))) => {
                if let Some(s) = &current {
                    s.state.lock().unwrap().pty.resize(cols, rows);
                }
            }
            Ok(Some(Frame::Control(ClientMsg::Detach))) => detach(current.take(), id),
            Ok(Some(Frame::Control(ClientMsg::Follow { session, agent }))) => {
                following.store(true, Ordering::Relaxed);
                match agent_transcript(&daemon, &session, &agent) {
                    Some(path) => {
                        following = Arc::new(AtomicBool::new(false));
                        let (stop, tx) = (following.clone(), tx.clone());
                        thread::spawn(move || {
                            agents::follow(path, stop, |msg| tx.try_send(Out::Control(msg)).is_ok())
                        });
                    }
                    None => reply(ServerMsg::Error {
                        message: format!("no transcript for agent {agent}"),
                    }),
                }
            }
            Ok(Some(Frame::Control(ClientMsg::Unfollow))) => {
                following.store(true, Ordering::Relaxed);
            }
            Ok(Some(Frame::Control(ClientMsg::Spawn {
                parent,
                cwd,
                name,
                task,
                claude_args,
            }))) => match spawn_worker(&daemon, parent, cwd, name, task, claude_args) {
                Ok(session) => reply(ServerMsg::Created { session }),
                Err(message) => reply(ServerMsg::Error { message }),
            },
            Ok(Some(Frame::Control(ClientMsg::Input { session, text }))) => {
                if let Err(message) = type_into(&daemon, &session, &text) {
                    reply(ServerMsg::Error { message });
                }
            }
            Ok(Some(Frame::Control(ClientMsg::Status { session }))) => {
                reply(worker_state(&daemon, &session));
            }
            Ok(Some(Frame::Control(ClientMsg::Upgrade { daemon: binary }))) => {
                // Returns only if it did not happen.
                let message = upgrade(&daemon, &binary);
                eprintln!("paddock-daemon: not replaced by {binary}: {message}");
                reply(ServerMsg::Error { message });
            }
            Ok(Some(Frame::Control(ClientMsg::Describe {
                session,
                name,
                color,
            }))) => {
                if let Err(message) = describe(&daemon, &session, name, color) {
                    reply(ServerMsg::Error { message });
                }
            }
            Ok(Some(Frame::Data(bytes))) => {
                if let Some(s) = &current {
                    let mut w = s.writer.lock().unwrap();
                    let _ = w.write_all(&bytes).and_then(|()| w.flush());
                }
            }
            Ok(None) | Err(_) => break,
        }
    }
    following.store(true, Ordering::Relaxed);
    detach(current.take(), id);
    daemon.inner.lock().unwrap().watchers.retain(|w| w.id != id);
}

/// The transcript of a subagent of the Claude Code running in `session`.
fn agent_transcript(daemon: &Daemon, session: &str, agent: &str) -> Option<PathBuf> {
    let conversation = {
        let inner = daemon.inner.lock().unwrap();
        inner
            .runtime
            .get(session)?
            .claude
            .as_ref()?
            .session_id
            .clone()
    };
    agents::agent_transcript(&probe::claude_dir(), &conversation, agent)
}

/// Remembers a new session. Its process starts on first attach.
fn create(daemon: &Daemon, cwd: Option<String>) -> String {
    remember(daemon, cwd, None, None, None, Vec::new(), None)
}

fn remember(
    daemon: &Daemon,
    cwd: Option<String>,
    parent: Option<String>,
    name: Option<String>,
    launch: Option<String>,
    claude_args: Vec<String>,
    pane_of: Option<String>,
) -> String {
    let cwd = cwd
        .filter(|dir| Path::new(dir).is_dir())
        .or_else(|| std::env::var("HOME").ok())
        .unwrap_or_else(|| "/".into());
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());

    let mut inner = daemon.inner.lock().unwrap();
    // An extra terminal of an extra terminal joins the same session.
    let pane_of = pane_of
        .and_then(|host| inner.store.get(&host).cloned())
        .map(|host| host.pane_of.unwrap_or(host.id));
    let id = loop {
        let id = random_id();
        if inner.store.get(&id).is_none() {
            break id;
        }
    };
    inner.store.records.push(Record {
        id: id.clone(),
        cwd,
        claude_session: None,
        created_at,
        parent,
        name,
        claude_name: None,
        color: None,
        launch,
        claude_args,
        pane_of,
    });
    inner.store.save();
    inner.broadcast();
    id
}

/// A name as it is kept: on one line, trimmed, at most `NAME_MAX` characters.
/// `None` when nothing is left of it.
fn clean_name(name: &str) -> Option<String> {
    let line: String = name
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let cut: String = line.trim().chars().take(NAME_MAX).collect();
    Some(cut.trim_end().to_string()).filter(|name| !name.is_empty())
}

/// Names or colours a session as the user asked. `None` leaves a field as it
/// is, and an empty one clears it. Nothing changes when anything is refused.
fn describe(
    daemon: &Daemon,
    id: &str,
    name: Option<String>,
    color: Option<String>,
) -> Result<(), String> {
    let color = color.map(|c| Some(c).filter(|c| !c.is_empty()));
    if let Some(Some(c)) = &color
        && !COLORS.contains(&c.as_str())
    {
        return Err(format!("no colour {c:?}: it is one of {}", COLORS.join(", ")));
    }
    let name = name.map(|n| clean_name(&n));

    let mut inner = daemon.inner.lock().unwrap();
    let record = inner
        .store
        .get_mut(id)
        .ok_or_else(|| format!("no session {id}"))?;
    let before = (record.name.clone(), record.color.clone());
    if let Some(name) = name {
        record.name = name;
    }
    if let Some(color) = color {
        record.color = color;
    }
    if before != (record.name.clone(), record.color.clone()) {
        inner.store.save();
        inner.broadcast();
    }
    Ok(())
}

/// How long sent input may take to be picked up before we stop assuming it will be.
const AWAIT_PICKUP: Duration = Duration::from_secs(30);

/// Size a worker's terminal has until someone looks at it.
const WORKER_SIZE: (u16, u16) = (120, 40);

/// Creates a session under `parent` and starts Claude Code on `task` in it at
/// once, without waiting for anyone to attach.
fn spawn_worker(
    daemon: &Arc<Daemon>,
    parent: Option<String>,
    cwd: Option<String>,
    name: Option<String>,
    task: String,
    claude_args: Vec<String>,
) -> Result<String, String> {
    if task.trim().is_empty() {
        return Err("a worker needs a task".into());
    }
    let (parent, cwd) = {
        let inner = daemon.inner.lock().unwrap();
        let parent = parent.filter(|p| inner.store.get(p).is_some());
        let inherited = parent
            .as_ref()
            .and_then(|p| inner.store.get(p))
            .map(|r| r.cwd.clone());
        (parent, cwd.or(inherited))
    };
    let id = remember(daemon, cwd, parent, name, Some(task), claude_args, None);

    let mut inner = daemon.inner.lock().unwrap();
    let record = inner.store.get(&id).cloned().ok_or("session vanished")?;
    match spawn_session(daemon, &record, WORKER_SIZE.0, WORKER_SIZE.1) {
        Ok(session) => {
            inner.live.insert(id.clone(), session);
            inner.broadcast();
            Ok(id)
        }
        Err(e) => {
            inner.store.remove(&id);
            inner.store.save();
            inner.broadcast();
            Err(e)
        }
    }
}

/// Appended to a worker's task so that its last message is worth reading.
fn worker_prompt(task: &str) -> String {
    format!(
        "{task}\n\n(You are a worker session started by another Claude Code session \
         acting as coordinator. A person may also talk to you here directly. When you \
         are done, end with a self-contained report of what you did and found: the \
         coordinator reads only your final message.)"
    )
}

/// Types text into a session as one bracketed paste, then presses Enter.
fn type_into(daemon: &Daemon, id: &str, text: &str) -> Result<(), String> {
    let session = {
        let mut inner = daemon.inner.lock().unwrap();
        let session = inner.live.get(id).cloned();
        if session.is_some() {
            inner.awaiting.insert(id.to_string(), Instant::now());
        }
        session
    };
    let session = session.ok_or_else(|| format!("session {id} is not running"))?;
    // No escape characters: they could end the paste early and act as keys.
    let text: String = text.chars().filter(|&c| c != '\x1b').collect();
    thread::spawn(move || {
        let write = |bytes: &[u8]| {
            let mut w = session.writer.lock().unwrap();
            let _ = w.write_all(bytes).and_then(|()| w.flush());
        };
        write(format!("\x1b[200~{text}\x1b[201~").as_bytes());
        // Claude Code takes an Enter that arrives with the paste as part of it.
        thread::sleep(Duration::from_millis(250));
        write(b"\r");
    });
    Ok(())
}

fn worker_state(daemon: &Daemon, id: &str) -> ServerMsg {
    let inner = daemon.inner.lock().unwrap();
    let runtime = inner.runtime.get(id).cloned().unwrap_or_default();
    let claude = runtime.claude.as_ref();
    let waiting = claude
        .and_then(|c| c.waiting.clone())
        .or_else(|| runtime.asking.clone());
    let state = if inner.store.get(id).is_none() {
        "gone"
    } else if !inner.live.contains_key(id) {
        "stopped"
    } else if waiting.is_some() {
        "blocked"
    } else if inner
        .awaiting
        .get(id)
        .is_some_and(|sent| sent.elapsed() < AWAIT_PICKUP)
    {
        "working"
    } else if let Some(claude) = claude {
        match claude.status.as_deref() {
            Some("idle") if runtime.finished => "done",
            // Idle before its first turn: the task has not been picked up yet.
            Some("idle") => "starting",
            _ => "working",
        }
    } else if runtime.seen_claude {
        "exited"
    } else {
        "starting"
    };
    ServerMsg::Worker {
        session: id.to_string(),
        state: state.to_string(),
        report: runtime
            .report
            .filter(|_| matches!(state, "done" | "exited")),
        waiting,
    }
}

fn random_id() -> String {
    let mut bytes = [0u8; 4];
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut bytes);
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn attach(
    daemon: &Arc<Daemon>,
    id: &str,
    cols: u16,
    rows: u16,
    peer: Peer,
) -> Result<Arc<Session>, String> {
    loop {
        let (session, started) = {
            let mut inner = daemon.inner.lock().unwrap();
            let Some(record) = inner.store.get(id).cloned() else {
                return Err(format!("no session {id}"));
            };
            match inner.live.get(id) {
                Some(s) => (s.clone(), false),
                None => {
                    let s = spawn_session(daemon, &record, cols, rows)?;
                    inner.live.insert(id.to_string(), s.clone());
                    inner.broadcast();
                    (s, true)
                }
            }
        };
        let mut st = session.state.lock().unwrap();
        if st.exited {
            // Lost a race with the process exiting; the session is being retired.
            continue;
        }
        if !started {
            st.pty.resize(cols, rows);
        }
        // Queued under the state lock so the replay lands before any live output.
        let _ = peer.tx.try_send(Out::Control(ServerMsg::Attached {
            session: session.id.clone(),
            pid: session.pid,
            started,
        }));
        // Always sent, even when empty: clients treat the first data frame as
        // the replay and hold back input until they have drawn it.
        let replay = st.scrollback.replay();
        let _ = peer.tx.try_send(Out::Data(replay.into()));
        st.clients.push(peer);
        drop(st);
        return Ok(session);
    }
}

fn detach(session: Option<Arc<Session>>, id: u64) {
    if let Some(s) = session {
        s.state.lock().unwrap().clients.retain(|c| c.id != id);
    }
}

/// The user closed the session: kill its process and forget it.
fn close(daemon: &Daemon, id: &str) {
    let live = daemon.inner.lock().unwrap().live.get(id).cloned();
    match live {
        Some(session) => {
            kill(&session);
            retire(daemon, &session, None);
        }
        None => {
            let mut inner = daemon.inner.lock().unwrap();
            if inner.store.remove(id) {
                let _ = fs::remove_file(daemon.scrollback_path(id));
                inner.store.save();
                inner.broadcast();
            }
        }
    }
}

/// Removes a session whose process ended or was closed, and tells everyone.
/// Safe to call twice for the same session.
fn retire(daemon: &Daemon, session: &Arc<Session>, code: Option<u32>) {
    {
        let mut inner = daemon.inner.lock().unwrap();
        let current = inner
            .live
            .get(&session.id)
            .is_some_and(|s| Arc::ptr_eq(s, session));
        if current {
            inner.live.remove(&session.id);
            inner.runtime.remove(&session.id);
            inner.store.remove(&session.id);
            inner.store.save();
            inner.broadcast();
        }
    }
    let mut st = session.state.lock().unwrap();
    if st.exited {
        return;
    }
    st.exited = true;
    st.scrollback.discard();
    attention::clear(&daemon.dir, &session.id);
    for c in st.clients.drain(..) {
        let msg = ServerMsg::Exited {
            session: session.id.clone(),
            code,
        };
        let _ = c.tx.try_send(Out::Control(msg));
    }
}

/// The user's shell, and whether to start it as a login shell.
/// `PADDOCK_SHELL` overrides it and is run without `-l`.
fn shell() -> (String, bool) {
    match std::env::var("PADDOCK_SHELL") {
        Ok(shell) => (shell, false),
        // A login shell, so PATH is right even when the daemon was started
        // with the bare launchd environment.
        Err(_) => (
            std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into()),
            true,
        ),
    }
}

fn quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', r"'\''"))
}

fn spawn_session(
    daemon: &Arc<Daemon>,
    record: &Record,
    cols: u16,
    rows: u16,
) -> Result<Arc<Session>, String> {
    let pair = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|e| e.to_string())?;

    let (shell, login) = shell();
    let mut cmd = CommandBuilder::new(&shell);
    if login {
        cmd.arg("-l");
    }
    let resume = record
        .claude_session
        .as_deref()
        .filter(|id| probe::valid_claude_session(id));
    let args: String = record
        .claude_args
        .iter()
        .map(|arg| format!(" {}", quote(arg)))
        .collect();
    let claude = match (resume, &record.launch) {
        // Claude Code was running here when the daemon last stopped: bring the
        // conversation back.
        (Some(claude_session), _) => Some(format!("claude --resume {claude_session}{args}")),
        // A worker that has not started on its task yet.
        (None, Some(task)) => Some(format!("claude{args} -- {}", quote(&worker_prompt(task)))),
        (None, None) => None,
    };
    if let Some(claude) = claude {
        // Leave a normal shell behind when Claude Code exits.
        let after = if login {
            format!("exec {} -l", quote(&shell))
        } else {
            format!("exec {}", quote(&shell))
        };
        cmd.arg("-i");
        cmd.arg("-c");
        cmd.arg(format!("{claude}; {after}"));
    }
    if Path::new(&record.cwd).is_dir() {
        cmd.cwd(&record.cwd);
    } else if let Some(home) = std::env::var_os("HOME") {
        cmd.cwd(home);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("PADDOCK_SESSION", &record.id);
    // `paddock` lets a session, or the Claude Code in it, start and steer workers.
    let bin = daemon.bin_dir();
    cmd.env("PADDOCK_CLI", bin.join("paddock"));
    let path = std::env::var("PATH").unwrap_or_default();
    cmd.env("PATH", format!("{}:{path}", bin.display()));

    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let pid = child.process_id().ok_or("the shell has no process id")?;
    // From here the terminal is ours as a plain descriptor and the shell as a
    // plain process id: both can be handed to a daemon that replaces this one.
    let pty = pair
        .master
        .as_raw_fd()
        .ok_or_else(|| "the terminal has no descriptor".to_string())
        .and_then(|fd| Pty::copy_of(fd).map_err(|e| e.to_string()))?;
    drop(pair.master);
    drop(child);

    let scrollback = Scrollback::open(&daemon.scrollback_path(&record.id));
    let session = run_session(daemon, &record.id, pty, pid, scrollback)?;
    eprintln!(
        "paddock-daemon: session {} started, pid {pid}{}",
        record.id,
        resume
            .map(|id| format!(", resuming claude {id}"))
            .unwrap_or_default()
    );
    Ok(session)
}

/// Starts relaying a terminal whose process `pid` is our child, until it ends.
fn run_session(
    daemon: &Arc<Daemon>,
    id: &str,
    pty: Pty,
    pid: u32,
    scrollback: Scrollback,
) -> Result<Arc<Session>, String> {
    let mut reader = pty.file().map_err(|e| e.to_string())?;
    let writer = pty.file().map_err(|e| e.to_string())?;
    let session = Arc::new(Session {
        id: id.to_string(),
        pid: Some(pid),
        state: Mutex::new(State {
            pty,
            scrollback,
            clients: Vec::new(),
            exited: false,
        }),
        writer: Mutex::new(writer),
        reaped: AtomicBool::new(false),
    });

    let s = session.clone();
    let daemon = daemon.clone();
    thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            // Nothing is read before the lock is held: a daemon taking over
            // holds it for good, and must not find output read but not kept.
            pty::wait_readable(reader.as_raw_fd());
            let mut st = s.state.lock().unwrap();
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            let chunk: Arc<[u8]> = Arc::from(&buf[..n]);
            st.scrollback.push(&buf[..n]);
            st.clients.retain(|c| {
                let ok = c.tx.try_send(Out::Data(chunk.clone())).is_ok();
                if !ok {
                    // Too far behind or gone: cut it loose rather than stall the session.
                    let _ = c.stream.shutdown(Shutdown::Both);
                }
                ok
            });
        }

        let code = pty::wait(pid);
        s.reaped.store(true, Ordering::SeqCst);
        eprintln!("paddock-daemon: session {} exited, code {code:?}", s.id);
        retire(&daemon, &s, code);
    });

    Ok(session)
}

/// Hangs up on a session's process, and ends it by force if that is ignored.
fn kill(session: &Arc<Session>) {
    let Some(pid) = session.pid else { return };
    if session.reaped.load(Ordering::SeqCst) {
        return;
    }
    pty::signal(pid, libc::SIGHUP);
    let session = session.clone();
    thread::spawn(move || {
        for _ in 0..5 {
            thread::sleep(Duration::from_millis(50));
            if session.reaped.load(Ordering::SeqCst) {
                return;
            }
        }
        pty::signal(pid, libc::SIGKILL);
    });
}

/// Takes over a terminal the daemon before us left open, its process still running.
fn adopt_session(daemon: &Arc<Daemon>, entry: &handoff::Entry) {
    // Ours either way, so that it is closed if nothing comes of it.
    let pty = match unsafe { Pty::adopt(entry.fd) } {
        Ok(pty) => pty,
        Err(e) => {
            eprintln!("paddock-daemon: session {} not taken over: {e}", entry.id);
            return;
        }
    };
    let mut inner = daemon.inner.lock().unwrap();
    if inner.store.get(&entry.id).is_none() {
        eprintln!("paddock-daemon: session {} is not remembered; letting it go", entry.id);
        return;
    }
    let scrollback = Scrollback::adopt(&daemon.scrollback_path(&entry.id));
    match run_session(daemon, &entry.id, pty, entry.pid, scrollback) {
        Ok(session) => {
            eprintln!("paddock-daemon: session {} taken over, pid {}", entry.id, entry.pid);
            inner.live.insert(entry.id.clone(), session);
            // The rest of what was known about it is found again by the next poll.
            let runtime = Runtime {
                seen_claude: entry.seen_claude,
                ..Runtime::default()
            };
            inner.runtime.insert(entry.id.clone(), runtime);
        }
        Err(e) => eprintln!("paddock-daemon: session {} not taken over: {e}", entry.id),
    }
}

/// Replaces this daemon with the binary at `binary`, in the same process:
/// the terminals stay open and the shells stay our children, so nothing
/// running in them notices. Returns only on failure, with everything as it was.
fn upgrade(daemon: &Daemon, binary: &str) -> String {
    // Held to the end: no session starts, stops or changes while we pack up.
    let inner = daemon.inner.lock().unwrap();
    let sessions: Vec<Arc<Session>> = inner.live.values().cloned().collect();
    // With these held, no output is being read: what the terminals say from
    // now on waits in them for the new daemon.
    let mut states: Vec<_> = sessions.iter().map(|s| s.state.lock().unwrap()).collect();

    let mut entries = Vec::new();
    for (session, state) in sessions.iter().zip(states.iter_mut()) {
        let Some(pid) = session.pid.filter(|_| !state.exited) else {
            continue;
        };
        state.scrollback.settle();
        entries.push(handoff::Entry {
            id: session.id.clone(),
            fd: state.pty.raw(),
            pid,
            seen_claude: inner.runtime.get(&session.id).is_some_and(|r| r.seen_claude),
        });
    }
    let file = daemon.dir.join("handoff.json");
    let handoff = handoff::Handoff {
        version: handoff::VERSION,
        listener: daemon.listener,
        lock: daemon.lock,
        sessions: entries,
    };
    if let Err(e) = handoff::write(&file, &handoff) {
        return e;
    }
    let give_up = |why: String| {
        let _ = fs::remove_file(&file);
        why
    };

    // Past `exec` there is no way back, so ask the new binary first.
    let checked = std::process::Command::new(binary)
        .arg("--check-handoff")
        .arg(&file)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .status();
    match checked {
        Ok(status) if status.success() => {}
        Ok(_) => return give_up(format!("{binary} cannot take over from this daemon")),
        Err(e) => return give_up(format!("cannot run {binary}: {e}")),
    }

    let kept: Vec<RawFd> = handoff
        .sessions
        .iter()
        .map(|entry| entry.fd)
        .chain([daemon.listener, daemon.lock])
        .collect();
    for &fd in &kept {
        let _ = pty::set_cloexec(fd, false);
    }
    eprintln!("paddock-daemon: handing {} session(s) to {binary}", handoff.sessions.len());
    let failed = std::process::Command::new(binary).arg("--adopt").arg(&file).exec();
    for &fd in &kept {
        let _ = pty::set_cloexec(fd, true);
    }
    give_up(format!("cannot start {binary}: {failed}"))
}

/// Refreshes each running session's directory, foreground program and Claude
/// Code conversation, saving and announcing whatever changed.
fn poll(daemon: &Daemon, watcher: &mut agents::Watcher) {
    let live: Vec<Arc<Session>> = daemon
        .inner
        .lock()
        .unwrap()
        .live
        .values()
        .cloned()
        .collect();
    let mut seen = Vec::new();
    let mut conversations = HashSet::new();
    for session in live {
        let Some(pid) = session.pid.map(|p| p as i32) else {
            continue;
        };
        let foreground = session.state.lock().unwrap().pty.foreground();
        // Looked up even when the shell leads the foreground group: a resumed
        // Claude Code may run without job control.
        let mut report = (None, false);
        let mut chosen_name = None;
        let claude = foreground.and_then(probe::claude_in_group).map(|process| {
            let busy = process.status.as_deref() != Some("idle");
            let observed = watcher.observe(&process.session_id, process.started_at, busy);
            conversations.insert(process.session_id.clone());
            report = (observed.report, observed.finished);
            chosen_name = process.name.clone().filter(|_| process.named_by_user);
            let (waiting, waiting_agent) =
                attention::waiting(&daemon.dir, &session.id, process.started_at).unzip();
            ClaudeInfo {
                session_id: process.session_id,
                name: process.name,
                waiting,
                waiting_agent: waiting_agent.flatten(),
                status: process.status,
                model: observed.model,
                context_tokens: observed.context_tokens,
                context_window: attention::context_window(&daemon.dir, &session.id),
                effort: observed.effort,
                activity: observed.activity,
                agents: observed.agents,
            }
        });
        let runtime = Runtime {
            command: foreground
                .filter(|&pgid| pgid != pid)
                .and_then(probe::name_of),
            claude,
            report: report.0,
            finished: report.1,
            seen_claude: false,
            branch: None,
            chosen_name,
            asking: None,
        };
        let at_prompt = foreground == Some(pid);
        // A program is in front and it is not a Claude Code we can see yet.
        let asking = (runtime.claude.is_none() && !at_prompt)
            .then(|| session.state.lock().unwrap().scrollback.tail(TRUST_TAIL))
            .filter(|tail| attention::trust_prompt(tail))
            .map(|_| "Claude Code is asking whether to trust this folder".to_string());
        let cwd = probe::cwd_of(pid);
        let runtime = Runtime {
            branch: cwd.as_deref().and_then(probe::git_branch),
            asking,
            ..runtime
        };
        seen.push((session, cwd, runtime, at_prompt));
    }
    watcher.retain(&conversations);

    let mut inner = daemon.inner.lock().unwrap();
    let (mut changed, mut dirty) = (false, false);
    // Sessions the user has just renamed in Claude Code: (id, new name, old name).
    let mut renamed = Vec::new();
    for (session, cwd, mut runtime, at_prompt) in seen {
        if !inner
            .live
            .get(&session.id)
            .is_some_and(|s| Arc::ptr_eq(s, &session))
        {
            continue;
        }
        let claude_session = runtime.claude.as_ref().map(|c| c.session_id.clone());
        let old_name = inner
            .runtime
            .get(&session.id)
            .and_then(|r| r.claude.as_ref())
            .and_then(|c| c.name.clone());
        runtime.seen_claude = runtime.claude.is_some()
            || inner
                .runtime
                .get(&session.id)
                .is_some_and(|r| r.seen_claude);
        if let Some(record) = inner.store.get_mut(&session.id) {
            if let Some(cwd) = cwd.filter(|cwd| *cwd != record.cwd) {
                record.cwd = cwd;
                dirty = true;
            }
            // Forget the conversation only once the shell is back in front. A
            // Claude Code that is still starting up, or sitting at its trust
            // dialog, has no record yet and must stay resumable.
            // Once a worker's Claude Code is up, a restart resumes it rather
            // than starting the task over.
            if claude_session.is_some() && record.launch.take().is_some() {
                dirty = true;
            }
            // A name given with /rename becomes the session's name, and stays
            // with it while it is stopped. Once: after that the session can be
            // given another name in the app, until the next /rename.
            if let Some(name) = runtime
                .chosen_name
                .clone()
                .filter(|n| record.claude_name.as_ref() != Some(n))
            {
                record.claude_name = Some(name.clone());
                dirty = true;
                if record.name.as_ref() != Some(&name) {
                    let label = record.name.replace(name.clone());
                    renamed.push((session.id.clone(), name, old_name.or(label)));
                }
            }
            if (claude_session.is_some() || at_prompt) && record.claude_session != claude_session {
                record.claude_session = claude_session;
                dirty = true;
            }
        }
        let busy = runtime.claude.as_ref().and_then(|c| c.status.as_deref()) == Some("busy");
        if busy {
            inner.awaiting.remove(&session.id);
        }
        if inner.runtime.get(&session.id) != Some(&runtime) {
            if runtime.claude.is_none() {
                // Claude Code left; its last hook event says nothing about the next one.
                attention::clear(&daemon.dir, &session.id);
            }
            inner.runtime.insert(session.id.clone(), runtime);
            changed = true;
        }
    }
    if dirty {
        inner.store.save();
    }
    if changed || dirty {
        inner.broadcast();
    }
    let notes = rename_notes(&inner, &renamed);
    drop(inner);
    for (id, text) in notes {
        let _ = type_into(daemon, &id, &text);
    }
}

/// What to type, and where, so that everyone working with a renamed session
/// learns its new name: its workers directly, its subagents through itself,
/// and, when it is a worker, its coordinator.
fn rename_notes(
    inner: &Inner,
    renamed: &[(String, String, Option<String>)],
) -> Vec<(String, String)> {
    let mut notes = Vec::new();
    let claude_in = |id: &str| inner.runtime.get(id).and_then(|r| r.claude.as_ref());
    for (id, name, old) in renamed {
        let was = match old.as_deref().filter(|old| old != name) {
            Some(old) => format!(" (it was \"{old}\")"),
            None => String::new(),
        };
        // Workers started from this session or from one of its extra terminals.
        let mine = |parent: &str| {
            parent == id
                || inner.store.get(parent).and_then(|p| p.pane_of.as_deref()) == Some(id.as_str())
        };
        for worker in &inner.store.records {
            let is_mine = worker.parent.as_deref().is_some_and(&mine);
            // Only where Claude Code is there to read it, not into a bare shell.
            if is_mine && claude_in(&worker.id).is_some() {
                notes.push((
                    worker.id.clone(),
                    format!(
                        "Note from Paddock, not a new task: the coordinator session that \
                         started you has been renamed to \"{name}\"{was}. Use that name if you \
                         address it. Carry on with what you were doing; no reply is needed."
                    ),
                ));
            }
        }
        // A renamed worker: its coordinator knows it by the old name.
        let coordinator = inner
            .store
            .get(id)
            .and_then(|r| r.parent.clone())
            .filter(|parent| claude_in(parent).is_some());
        if let Some(coordinator) = coordinator {
            notes.push((
                coordinator,
                format!(
                    "Note from Paddock, not a new task: your worker {id} has been renamed \
                     to \"{name}\"{was}. `paddock` commands still take its id, {id}. Carry on \
                     with what you were doing; no reply is needed."
                ),
            ));
        }
        let running: Vec<&str> = claude_in(id)
            .map(|c| {
                c.agents
                    .iter()
                    .filter(|a| a.status == "running")
                    .map(|a| a.id.as_str())
                    .collect()
            })
            .unwrap_or_default();
        if !running.is_empty() {
            notes.push((
                id.clone(),
                format!(
                    "Note from Paddock: this session has been renamed to \"{name}\"{was}. \
                     Tell each of your running subagents (agent ids: {}) with SendMessage \
                     that their coordinator is now called \"{name}\", then carry on.",
                    running.join(", ")
                ),
            ));
        }
    }
    notes
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(1),
        cols: cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}
