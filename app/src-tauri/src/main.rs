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
use tauri::menu::{Menu, MenuItemBuilder, PredefinedMenuItem};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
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

/// Preferences of the windows, kept beside the daemon's data.
fn settings_path() -> PathBuf {
    home_dir().join("app-settings.json")
}

/// The saved settings, or null when none have been saved yet.
#[tauri::command]
fn get_settings() -> serde_json::Value {
    fs::read(settings_path())
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(serde_json::Value::Null)
}

/// Saves the settings and tells every window, so they apply at once.
#[tauri::command]
fn set_settings(app: AppHandle, settings: serde_json::Value) -> Result<(), String> {
    let path = settings_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    // Written whole, then renamed, so a crash never leaves half a file.
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    app.emit("settings", settings).map_err(|e| e.to_string())
}

/// Opens the Settings window, or brings it forward if it is already open.
fn open_settings(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    // For checking a pane without a hand on its tab.
    let pane = std::env::var("PADDOCK_OPEN_SETTINGS").unwrap_or_default();
    let first = if pane == "themes" { "themes" } else { "general" };
    let built = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
        .initialization_script(format!("window.__pane = '{first}';"))
        .title("Settings")
        .inner_size(560.0, 600.0)
        .resizable(false)
        .minimizable(false)
        .maximizable(false)
        .build();
    if let Err(e) = built {
        eprintln!("paddock: cannot open the Settings window: {e}");
    }
}

/// The standard menu, plus Settings where each platform keeps it.
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    // The first menu is the application menu on macOS, File elsewhere.
    if let Some(first) = menu.items()?.first().and_then(|item| item.as_submenu()) {
        let separator = PredefinedMenuItem::separator(app)?;
        if cfg!(target_os = "macos") {
            // After "About Paddock" and its separator.
            first.insert_items(&[&settings, &separator], 2)?;
        } else {
            first.insert_items(&[&settings, &separator], 0)?;
        }
    }
    Ok(menu)
}

fn main() {
    tauri::Builder::default()
        .menu(app_menu)
        .on_menu_event(|app, event| {
            if event.id() == "settings" {
                open_settings(app);
            }
        })
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // For checking the Settings window without a hand on the menu.
            if std::env::var_os("PADDOCK_OPEN_SETTINGS").is_some() {
                open_settings(app.handle());
            }
            Ok(())
        })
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
            send_input,
            get_settings,
            set_settings
        ])
        .run(tauri::generate_context!())
        .expect("error while running Paddock");
}
