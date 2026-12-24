//! The UI process. It owns no terminals: it bridges the webview to the daemon
//! socket, and starts the daemon when it is not already running.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod changes;
mod hook;
// The same file the `paddock lesson` command keeps.
#[allow(dead_code)]
#[path = "../../../crates/daemon/src/cli/lessons.rs"]
mod lessons;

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
                Frame::Control(ServerMsg::Hello { protocol, .. }) if protocol == PROTOCOL => continue,
                Frame::Control(ServerMsg::Hello { protocol, .. }) => {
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

/// Names or colours a session. `None` leaves a field as it is, an empty one
/// clears it. A refusal arrives as an `error` event on the watch connection.
#[tauri::command]
fn describe_session(
    conns: State<Conns>,
    session: String,
    name: Option<String>,
    color: Option<String>,
) -> Result<(), String> {
    control(
        &conns,
        &ClientMsg::Describe {
            session,
            name,
            color,
        },
    )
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

/// The first release whose daemon can be replaced in place by a newer one.
const HANDOFF_FROM: &str = "0.1.17";
/// Whether the daemon on the socket has been looked at since this app started.
static DAEMON_CHECKED: Mutex<bool> = Mutex::new(false);

/// If an older daemon is running, has it replace itself with ours, keeping
/// every terminal open. Done once, before this app's first connection; a
/// daemon too old for that, or one that refuses, is left as it is.
fn refresh_daemon() {
    // Held throughout, so connections made meanwhile wait for the outcome.
    let mut checked = DAEMON_CHECKED.lock().unwrap();
    if *checked {
        return;
    }
    *checked = true;
    let ours = env!("CARGO_PKG_VERSION");
    let Some(theirs) = daemon_version() else { return };
    if release(&theirs) < release(HANDOFF_FROM) || release(&theirs) >= release(ours) {
        return;
    }
    let (Ok(binary), Ok(mut stream)) = (daemon_path(), UnixStream::connect(socket_path())) else {
        return;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let msg = ClientMsg::Upgrade {
        daemon: binary.display().to_string(),
    };
    if write_control(&mut stream, &msg).is_err() {
        return;
    }
    // It answers only to refuse; otherwise the connection closes as it goes.
    let mut reader = BufReader::new(stream);
    loop {
        match read_frame::<_, ServerMsg>(&mut reader) {
            Ok(Some(Frame::Control(ServerMsg::Error { message }))) => {
                eprintln!("paddock: daemon {theirs} was not replaced: {message}");
                return;
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => break,
        }
    }
    // The new one answers on the same socket once it has taken over.
    let deadline = Instant::now() + Duration::from_secs(10);
    while daemon_version().as_deref() != Some(ours) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
}

fn connect_or_spawn() -> Result<UnixStream, String> {
    refresh_daemon();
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

/// The oldest daemon that has everything this app shows. Raise it to the
/// release in hand whenever the daemon gains something the app relies on.
const DAEMON_WANTED: &str = "0.1.11";

const SKILL: &str = "skills/paddock-workers/SKILL.md";

/// Claude Code's own folder.
fn claude_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return PathBuf::from(dir);
    }
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".claude")
}

/// The skill as shipped inside this app.
fn bundled_skill(app: &AppHandle) -> Result<Vec<u8>, String> {
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    fs::read(dir.join(SKILL)).map_err(|e| format!("the skill is missing from this app: {e}"))
}

#[derive(Serialize)]
struct SetupStatus {
    /// This app's release.
    app: String,
    /// The running daemon's release: empty when it is too old to say, absent
    /// when no daemon is running.
    daemon: Option<String>,
    /// Whether the daemon is older than this app needs.
    daemon_stale: bool,
    /// `current`, `outdated` (differs from the one shipped here) or `missing`.
    skill: &'static str,
    skill_path: String,
    /// `current`, `outdated` (the script differs from the one shipped here or
    /// is gone) or `missing` (Claude Code does not run it on every event).
    hook: &'static str,
}

const HOOK: &str = "hooks/paddock-hook";

fn user_home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
}

fn bundled_hook(app: &AppHandle) -> Result<Vec<u8>, String> {
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    fs::read(dir.join(HOOK)).map_err(|e| format!("the hook is missing from this app: {e}"))
}

/// Claude Code's settings: an empty object when there is no file yet.
fn claude_settings() -> Result<serde_json::Value, String> {
    let path = claude_dir().join("settings.json");
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("cannot read {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!({})),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

fn hook_status(app: &AppHandle) -> &'static str {
    let Ok(settings) = claude_settings() else {
        return "missing";
    };
    if !hook::missing(&settings).is_empty() {
        return "missing";
    }
    let shipped = bundled_hook(app).ok();
    let stale = hook::scripts(&settings, &user_home())
        .iter()
        .any(|script| fs::read(script).ok() != shipped);
    if stale && shipped.is_some() { "outdated" } else { "current" }
}

fn write_script(path: &std::path::Path, script: &[u8]) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(path, script).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())
}

/// Sets up the hook: brings the scripts Claude Code already runs up to date,
/// and registers the hook for the events that lack it. The settings file is
/// copied to `settings.json.paddock-backup` before it is changed.
#[tauri::command(async)]
fn install_hook(app: AppHandle) -> Result<(), String> {
    let shipped = bundled_hook(&app)?;
    let mut settings = claude_settings()?;
    for script in hook::scripts(&settings, &user_home()) {
        if fs::read(&script).ok().as_ref() != Some(&shipped) {
            write_script(&script, &shipped)?;
        }
    }
    if !hook::missing(&settings).is_empty() {
        let script = home_dir().join("bin").join("paddock-hook");
        write_script(&script, &shipped)?;
        hook::register(&mut settings, &hook::command_for(&script, &user_home()))?;
        let path = claude_dir().join("settings.json");
        if path.exists() {
            fs::copy(&path, path.with_file_name("settings.json.paddock-backup")).map_err(|e| e.to_string())?;
        } else {
            fs::create_dir_all(claude_dir()).map_err(|e| e.to_string())?;
        }
        let mut text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
        text.push('\n');
        // Written in place, so a settings file that is a link stays one.
        fs::write(&path, text).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    }
    app.emit("setup", ()).map_err(|e| e.to_string())
}

fn release(version: &str) -> Vec<u32> {
    version.split('.').map(|part| part.parse().unwrap_or(0)).collect()
}

/// The release of the daemon on the socket, without starting one.
fn daemon_version() -> Option<String> {
    let stream = UnixStream::connect(socket_path()).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    match read_frame::<_, ServerMsg>(&mut BufReader::new(stream)) {
        Ok(Some(Frame::Control(ServerMsg::Hello { version, .. }))) => Some(version),
        _ => None,
    }
}

/// What is set up outside the app: the daemon in use, the skill and the hook.
#[tauri::command(async)]
fn setup_status(app: AppHandle) -> SetupStatus {
    let installed = claude_dir().join(SKILL);
    let skill = match (fs::read(&installed), bundled_skill(&app)) {
        (Err(_), _) => "missing",
        (Ok(have), Ok(shipped)) if have != shipped => "outdated",
        _ => "current",
    };
    let hook = hook_status(&app);
    let daemon = daemon_version();
    SetupStatus {
        app: env!("CARGO_PKG_VERSION").into(),
        daemon_stale: daemon.as_deref().is_some_and(|v| release(v) < release(DAEMON_WANTED)),
        daemon,
        skill,
        skill_path: installed.display().to_string(),
        hook,
    }
}

/// Copies the skill shipped in this app into Claude Code's skills.
#[tauri::command(async)]
fn install_skill(app: AppHandle) -> Result<(), String> {
    let shipped = bundled_skill(&app)?;
    let target = claude_dir().join(SKILL);
    fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(&target, shipped).map_err(|e| format!("cannot write {}: {e}", target.display()))?;
    app.emit("setup", ()).map_err(|e| e.to_string())
}

/// The process on the other end of the daemon socket.
fn daemon_pid(stream: &UnixStream) -> Option<i32> {
    use std::os::fd::AsRawFd;
    let fd = stream.as_raw_fd();
    #[cfg(target_os = "macos")]
    {
        let mut pid: libc::pid_t = 0;
        let mut len = size_of::<libc::pid_t>() as libc::socklen_t;
        let done = unsafe {
            libc::getsockopt(fd, libc::SOL_LOCAL, libc::LOCAL_PEERPID, (&raw mut pid).cast(), &mut len)
        };
        (done == 0 && pid > 0).then_some(pid)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut cred = libc::ucred { pid: 0, uid: 0, gid: 0 };
        let mut len = size_of::<libc::ucred>() as libc::socklen_t;
        let done = unsafe {
            libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_PEERCRED, (&raw mut cred).cast(), &mut len)
        };
        (done == 0 && cred.pid > 0).then_some(cred.pid)
    }
}

/// Stops the running daemon and starts the one shipped with this app. The
/// programs in its terminals end; the sessions themselves come back.
#[tauri::command(async)]
fn restart_daemon(app: AppHandle) -> Result<(), String> {
    if let Ok(stream) = UnixStream::connect(socket_path()) {
        let pid = daemon_pid(&stream).ok_or("cannot tell which process the daemon is")?;
        drop(stream);
        if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
            return Err(format!("cannot stop the daemon (process {pid})"));
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while unsafe { libc::kill(pid, 0) } == 0 {
            if Instant::now() > deadline {
                return Err(format!("the daemon (process {pid}) did not stop"));
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    // The main window reconnects by itself; this covers it being closed.
    connect_or_spawn()?;
    app.emit("setup", ()).map_err(|e| e.to_string())
}

/// Opens a link from a terminal in the system's browser or mail program.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let known = ["http://", "https://", "mailto:"].iter().any(|scheme| url.starts_with(scheme));
    if !known || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("not opening {url:?}: only web and mail links are opened"));
    }
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    Command::new(opener)
        .arg(&url)
        .stdin(Stdio::null())
        .spawn()
        .map(|mut child| {
            thread::spawn(move || {
                let _ = child.wait();
            });
        })
        .map_err(|e| format!("cannot open {url}: {e}"))
}

/// What the session in `dir` has changed in its checkout.
#[tauri::command(async)]
fn changes_read(dir: String) -> Result<changes::Changes, String> {
    changes::changes(std::path::Path::new(&dir))
}

#[tauri::command(async)]
fn changes_diff(dir: String, path: String) -> Result<String, String> {
    changes::diff(std::path::Path::new(&dir), &path)
}

/// Merges the worktree at `dir` into the checkout it was made from.
#[tauri::command(async)]
fn changes_merge(dir: String) -> Result<String, String> {
    changes::merge(std::path::Path::new(&dir))
}

/// Removes the worktree at `dir` and its branch; with `force`, unmerged and uncommitted work too.
#[tauri::command(async)]
fn worktree_remove(dir: String, force: bool) -> Result<(), String> {
    changes::remove(std::path::Path::new(&dir), force)
}

/// The lessons kept for the workers of the repository at `project`.
#[tauri::command]
fn lessons_read(project: String) -> Vec<String> {
    lessons::load(std::path::Path::new(&project))
}

/// Replaces them. An empty list leaves an empty file, so the change shows in git.
#[tauri::command]
fn lessons_write(project: String, lessons: Vec<String>) -> Result<(), String> {
    let root = std::path::Path::new(&project);
    if !root.is_dir() {
        return Err(format!("{project} is not a folder"));
    }
    let mut kept = Vec::new();
    for lesson in &lessons {
        lessons::add(&mut kept, lesson);
    }
    if kept.is_empty() && !lessons::file(root).exists() {
        return Ok(());
    }
    lessons::save(root, &kept)
}

/// Opens Settings, on `pane` when one is named.
#[tauri::command]
fn show_settings(app: AppHandle, pane: Option<String>) {
    open_settings(&app, pane.as_deref());
}

/// Opens the Settings window, or brings it forward if it is already open.
fn open_settings(app: &AppHandle, pane: Option<&str>) {
    let pane = pane.filter(|p| ["general", "themes", "setup"].contains(p));
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.unminimize();
        let _ = window.set_focus();
        if let Some(pane) = pane {
            let _ = window.emit("pane", pane);
        }
        return;
    }
    let first = pane.unwrap_or("general");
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
                open_settings(app, None);
            }
        })
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // For checking the Settings window without a hand on the menu.
            // Its value may name a pane: themes or setup.
            if let Ok(pane) = std::env::var("PADDOCK_OPEN_SETTINGS") {
                open_settings(app.handle(), Some(&pane));
            }
            Ok(())
        })
        .manage(Conns::default())
        .invoke_handler(tauri::generate_handler![
            watch,
            create_session,
            close_session,
            describe_session,
            attach,
            pty_write,
            pty_resize,
            detach,
            follow,
            unfollow,
            send_input,
            get_settings,
            set_settings,
            setup_status,
            install_skill,
            install_hook,
            restart_daemon,
            show_settings,
            changes_read,
            changes_diff,
            changes_merge,
            worktree_remove,
            lessons_read,
            lessons_write,
            open_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running Paddock");
}
