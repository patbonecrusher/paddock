//! Read-only looks at other processes: working directory, name, and whether a
//! process group is a Claude Code session.

use std::path::PathBuf;

/// The working directory of a process.
#[cfg(target_os = "macos")]
pub fn cwd_of(pid: i32) -> Option<String> {
    use std::ffi::{CStr, c_char, c_int, c_void};
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as c_int;
    let n = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            &mut info as *mut _ as *mut c_void,
            size,
        )
    };
    if n != size {
        return None;
    }
    let path = unsafe { CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr() as *const c_char) };
    let path = path.to_str().ok()?;
    (!path.is_empty()).then(|| path.to_string())
}

#[cfg(not(target_os = "macos"))]
pub fn cwd_of(pid: i32) -> Option<String> {
    let path = std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
    Some(path.to_str()?.to_string())
}

/// The short name of a process, as `ps` shows it.
#[cfg(target_os = "macos")]
pub fn name_of(pid: i32) -> Option<String> {
    let mut buf = [0u8; 256];
    let n = unsafe {
        libc::proc_name(
            pid,
            buf.as_mut_ptr() as *mut std::ffi::c_void,
            buf.len() as u32,
        )
    };
    if n <= 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}

#[cfg(not(target_os = "macos"))]
pub fn name_of(pid: i32) -> Option<String> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    let name = name.trim_end();
    (!name.is_empty()).then(|| name.to_string())
}

/// The branch checked out in the git repository (or worktree) containing `cwd`.
pub fn git_branch(cwd: &str) -> Option<String> {
    let mut dir = Some(std::path::Path::new(cwd));
    while let Some(d) = dir {
        let dot_git = d.join(".git");
        if dot_git.is_dir() {
            return head_branch(&dot_git);
        }
        // In a linked worktree `.git` is a file pointing at the real directory.
        if let Ok(pointer) = std::fs::read_to_string(&dot_git) {
            let git_dir = pointer.trim().strip_prefix("gitdir: ")?;
            return head_branch(&d.join(git_dir));
        }
        dir = d.parent();
    }
    None
}

/// The repository `cwd` belongs to: its top folder. A linked worktree belongs
/// to the repository it was made from, wherever its own folder is.
pub fn git_project(cwd: &str) -> Option<String> {
    let mut dir = Some(std::path::Path::new(cwd));
    while let Some(d) = dir {
        let dot_git = d.join(".git");
        // Resolved, so that a repository and its worktrees name the same folder.
        let resolved = |path: &std::path::Path| {
            let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
            path.to_string_lossy().into_owned()
        };
        if dot_git.is_dir() {
            return Some(resolved(d));
        }
        if let Ok(pointer) = std::fs::read_to_string(&dot_git) {
            let git_dir = d.join(pointer.trim().strip_prefix("gitdir: ")?);
            // A worktree's git folder names the shared one, usually as `../..`.
            let main = std::fs::read_to_string(git_dir.join("commondir"))
                .ok()
                .and_then(|common| std::fs::canonicalize(git_dir.join(common.trim())).ok())
                .filter(|common| common.file_name().is_some_and(|name| name == ".git"))
                .and_then(|common| common.parent().map(|p| p.to_path_buf()));
            // Anything else with a `.git` file, such as a submodule, stands alone.
            return Some(resolved(&main.unwrap_or_else(|| d.to_path_buf())));
        }
        dir = d.parent();
    }
    None
}

fn head_branch(git_dir: &std::path::Path) -> Option<String> {
    let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    head.trim()
        .strip_prefix("ref: refs/heads/")
        .map(str::to_string)
}

pub fn claude_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return PathBuf::from(dir);
    }
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".claude")
}

/// A session id is pasted into a shell command on restore, so be strict.
pub fn valid_claude_session(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// A running Claude Code instance, as far as its own record tells.
pub struct ClaudeProcess {
    pub session_id: String,
    pub name: Option<String>,
    /// The name was given by the user (`/rename`, `--name`), not made up by
    /// Claude Code from the directory or the conversation.
    pub named_by_user: bool,
    pub status: Option<String>,
    /// Milliseconds since the epoch.
    pub started_at: u64,
}

/// Finds a Claude Code process in the given process group.
///
/// Claude Code writes `sessions/<pid>.json` for each running instance. That
/// file is not a documented interface, so every field is treated as optional.
pub fn claude_in_group(pgid: i32) -> Option<ClaudeProcess> {
    let dir = claude_dir().join("sessions");
    for entry in std::fs::read_dir(&dir).ok()?.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|n| n.strip_suffix(".json")) else {
            continue;
        };
        let Ok(pid) = pid.parse::<i32>() else {
            continue;
        };
        if unsafe { libc::getpgid(pid) } != pgid {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            continue;
        };
        let text = |key: &str| json.get(key).and_then(|v| v.as_str()).map(str::to_string);
        let Some(session_id) = text("sessionId").filter(|id| valid_claude_session(id)) else {
            continue;
        };
        return Some(ClaudeProcess {
            session_id,
            name: text("name"),
            named_by_user: json["nameSource"]
                .as_str()
                .is_some_and(|source| !matches!(source, "derived" | "auto")),
            status: text("status"),
            started_at: json.get("startedAt").and_then(|v| v.as_u64()).unwrap_or(0),
        });
    }
    None
}
