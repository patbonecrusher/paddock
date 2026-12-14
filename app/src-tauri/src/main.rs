//! The UI process. It owns no terminals: it bridges the webview to the daemon
//! socket, and starts the daemon when it is not already running.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use paddock_proto::{
    ClientMsg, Frame, PROTOCOL, ServerMsg, home_dir, read_frame, socket_path, write_control,
    write_data,
};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::BufReader;
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

/// Write halves of the daemon connections: one for the session list, and one
/// per attached session so that several terminals can stream at once.
#[derive(Default)]
struct Conns {
    control: Mutex<Option<UnixStream>>,
    sessions: Mutex<HashMap<String, UnixStream>>,
    /// The one subagent transcript being followed, if any.
    feed: Mutex<Option<UnixStream>>,
}

#[derive(Serialize, Clone)]
#[serde(untagged)]
enum UiEvent {
    Server(ServerMsg),
    Local(LocalEvent),
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
enum LocalEvent {
    /// The daemon connection dropped. Sessions may well still be running.
    Disconnected,
    /// The running daemon is from a different build than this app.
    Outdated { daemon: u32, app: u32 },
}

fn replace(slot: Option<UnixStream>) {
    if let Some(old) = slot {
        let _ = old.shutdown(Shutdown::Both);
    }
}

/// Connects to the daemon (starting it if needed) and streams the session
/// list, plus replies to `create_session`, to `on_event`.
#[tauri::command]
fn watch(conns: State<Conns>, on_event: Channel<UiEvent>) -> Result<(), String> {
    let mut stream = connect_or_spawn()?;
    write_control(&mut stream, &ClientMsg::Watch).map_err(|e| e.to_string())?;
    let read_half = stream.try_clone().map_err(|e| e.to_string())?;
    replace(conns.control.lock().unwrap().replace(stream));

    thread::spawn(move || {
        let mut reader = BufReader::new(read_half);
        while let Ok(Some(frame)) = read_frame::<_, ServerMsg>(&mut reader) {
            let event = match frame {
                Frame::Control(ServerMsg::Hello { protocol }) if protocol == PROTOCOL => continue,
                Frame::Control(ServerMsg::Hello { protocol }) => {
                    UiEvent::Local(LocalEvent::Outdated {
                        daemon: protocol,
                        app: PROTOCOL,
                    })
                }
                Frame::Control(msg) => UiEvent::Server(msg),
                Frame::Data(_) => continue,
            };
            if on_event.send(event).is_err() {
                break;
            }
        }
        let _ = on_event.send(UiEvent::Local(LocalEvent::Disconnected));
    });
    Ok(())
}

#[tauri::command]
fn create_session(
    conns: State<Conns>,
    cwd: Option<String>,
    pane_of: Option<String>,
) -> Result<(), String> {
    control(&conns, &ClientMsg::Create { cwd, pane_of })
}

#[tauri::command]
fn close_session(conns: State<Conns>, session: String) -> Result<(), String> {
    control(&conns, &ClientMsg::Close { session })
}

/// Types `text` into a session and presses Enter. It need not be attached.
#[tauri::command]
fn send_input(conns: State<Conns>, session: String, text: String) -> Result<(), String> {
    control(&conns, &ClientMsg::Input { session, text })
}

fn control(conns: &Conns, msg: &ClientMsg) -> Result<(), String> {
    let mut guard = conns.control.lock().unwrap();
    let stream = guard.as_mut().ok_or("not connected")?;
    write_control(stream, msg).map_err(|e| e.to_string())
}

/// Attaches to `session` on its own connection. Terminal bytes arrive on
/// `on_data`, everything else on `on_event`.
#[tauri::command]
fn attach(
    conns: State<Conns>,
    session: String,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
    on_event: Channel<UiEvent>,
) -> Result<(), String> {
    let mut stream = connect_or_spawn()?;
    let msg = ClientMsg::Attach {
        session: session.clone(),
        cols,
        rows,
    };
    write_control(&mut stream, &msg).map_err(|e| e.to_string())?;
    let read_half = stream.try_clone().map_err(|e| e.to_string())?;
    replace(conns.sessions.lock().unwrap().insert(session, stream));

    thread::spawn(move || {
        let mut reader = BufReader::new(read_half);
        loop {
            let sent = match read_frame::<_, ServerMsg>(&mut reader) {
                Ok(Some(Frame::Data(bytes))) => on_data.send(InvokeResponseBody::Raw(bytes)),
                Ok(Some(Frame::Control(ServerMsg::Hello { .. }))) => continue,
                Ok(Some(Frame::Control(msg))) => on_event.send(UiEvent::Server(msg)),
                Ok(None) | Err(_) => break,
            };
            if sent.is_err() {
                break;
            }
        }
        let _ = on_event.send(UiEvent::Local(LocalEvent::Disconnected));
    });
    Ok(())
}

#[tauri::command]
fn pty_write(conns: State<Conns>, session: String, data: String) -> Result<(), String> {
    with_session(&conns, &session, |s| write_data(s, data.as_bytes()))
}

#[tauri::command]
fn pty_resize(conns: State<Conns>, session: String, cols: u16, rows: u16) -> Result<(), String> {
    with_session(&conns, &session, |s| {
        write_control(s, &ClientMsg::Resize { cols, rows })
    })
}

/// Drops one session's connection. The session keeps running in the daemon.
#[tauri::command]
fn detach(conns: State<Conns>, session: String) {
    replace(conns.sessions.lock().unwrap().remove(&session));
}

/// Streams one subagent's transcript to `on_event`, replacing any earlier one.
#[tauri::command]
fn follow(
    conns: State<Conns>,
    session: String,
    agent: String,
    on_event: Channel<UiEvent>,
) -> Result<(), String> {
    let mut stream = connect_or_spawn()?;
    write_control(&mut stream, &ClientMsg::Follow { session, agent }).map_err(|e| e.to_string())?;
    let read_half = stream.try_clone().map_err(|e| e.to_string())?;
    replace(conns.feed.lock().unwrap().replace(stream));

    thread::spawn(move || {
        let mut reader = BufReader::new(read_half);
        while let Ok(Some(frame)) = read_frame::<_, ServerMsg>(&mut reader) {
            let Frame::Control(msg) = frame else { continue };
            if matches!(msg, ServerMsg::Hello { .. }) {
                continue;
            }
            if on_event.send(UiEvent::Server(msg)).is_err() {
                break;
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn unfollow(conns: State<Conns>) {
    replace(conns.feed.lock().unwrap().take());
}

fn with_session(
    conns: &Conns,
    session: &str,
    f: impl FnOnce(&mut UnixStream) -> std::io::Result<()>,
) -> Result<(), String> {
    let mut guard = conns.sessions.lock().unwrap();
    let stream = guard.get_mut(session).ok_or("not attached")?;
    f(stream).map_err(|e| e.to_string())
}

fn connect_or_spawn() -> Result<UnixStream, String> {
    let sock = socket_path();
    if let Ok(stream) = UnixStream::connect(&sock) {
        return Ok(stream);
    }
    spawn_daemon()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match UnixStream::connect(&sock) {
            Ok(stream) => return Ok(stream),
            Err(e) if Instant::now() > deadline => {
                return Err(format!("daemon did not come up: {e}"));
            }
            Err(_) => thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn daemon_path() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("PADDOCK_DAEMON") {
        return Ok(path.into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let path = exe.with_file_name("paddock-daemon");
    if path.exists() {
        Ok(path)
    } else {
        Err(format!("daemon binary not found at {}", path.display()))
    }
}

/// Starts the daemon in its own session so it survives this app quitting.
fn spawn_daemon() -> Result<(), String> {
    let dir = home_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("daemon.log"))
        .map_err(|e| e.to_string())?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(daemon_path()?);
    cmd.stdin(Stdio::null()).stdout(log).stderr(log_err);
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("could not start daemon: {e}"))?;
    // Reap it if it ever exits while we are still alive.
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(Conns::default())
        .invoke_handler(tauri::generate_handler![
            watch,
            create_session,
            close_session,
            attach,
            pty_write,
            pty_resize,
            detach,
            follow,
            unfollow,
            send_input
        ])
        .run(tauri::generate_context!())
        .expect("error while running Paddock");
}
