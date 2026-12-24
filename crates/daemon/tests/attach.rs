//! End-to-end tests against the real daemon binary.

use paddock_proto::{
    ClientMsg, FeedEntry, Frame, ServerMsg, SessionInfo, read_frame, write_control, write_data,
};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// A daemon with its own data directory and a stand-in `claude` on PATH.
struct Env {
    home: PathBuf,
    daemon: Option<Child>,
}

impl Env {
    fn new(name: &str) -> Env {
        let home = std::env::temp_dir().join(format!("bu-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::create_dir_all(home.join("work/sub")).unwrap();
        // An existing list, so the daemon does not seed its first-run session.
        std::fs::write(home.join("sessions.json"), r#"{"sessions":[]}"#).unwrap();
        // Records itself the way Claude Code does, then waits for input.
        let fake = home.join("bin/claude");
        std::fs::write(
            &fake,
            r#"#!/bin/sh
id=11111111-aaaa
if [ "$1" = "--resume" ]; then id=$2; echo "resumed-$2-ok"; fi
if [ "$1" = "--settings" ]; then echo "settings-received: $2"; shift 2; fi
if [ "$1" = "--permission-mode" ]; then echo "mode-received: $2"; shift 2; fi
if [ "$1" = "--model" ]; then model=$2; shift 2; fi
if [ "$1" = "--" ]; then
  # Started as a worker: note the task, and leave a finished transcript.
  id="worker-$$"
  echo "task-received: $2"
  mkdir -p "$CLAUDE_CONFIG_DIR/projects/-w"
  printf '{"type":"assistant","message":{"content":[{"type":"text","text":"report: model=%s"}],"stop_reason":"end_turn"}}\n' "$model" \
    > "$CLAUDE_CONFIG_DIR/projects/-w/$id.jsonl"
fi
mkdir -p "$CLAUDE_CONFIG_DIR/sessions"
printf '{"pid":%s,"sessionId":"%s","name":"fake","status":"idle"}' $$ "$id" \
  > "$CLAUDE_CONFIG_DIR/sessions/$$.json"
while read line; do :; done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut env = Env { home, daemon: None };
        env.start();
        env
    }

    fn start(&mut self) {
        let path = format!(
            "{}:{}",
            self.home.join("bin").display(),
            std::env::var("PATH").unwrap()
        );
        let child = Command::new(env!("CARGO_BIN_EXE_paddock-daemon"))
            .env("PADDOCK_HOME", &self.home)
            .env("PADDOCK_SHELL", "/bin/sh")
            .env("CLAUDE_CONFIG_DIR", self.home.join("claude"))
            .env("PATH", path)
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        self.daemon = Some(child);
    }

    /// Stops the daemon the hard way, as a crash or power loss would.
    fn kill(&mut self) {
        if let Some(mut child) = self.daemon.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn connect(&self) -> UnixStream {
        let sock = self.home.join("daemon.sock");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match UnixStream::connect(&sock) {
                Ok(mut s) => {
                    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
                    let hello = next_control(&mut s);
                    assert_eq!(
                        hello,
                        ServerMsg::Hello {
                            protocol: paddock_proto::PROTOCOL,
                            version: env!("CARGO_PKG_VERSION").into(),
                        }
                    );
                    return s;
                }
                Err(e) if Instant::now() > deadline => panic!("daemon never came up: {e}"),
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    }

    fn work(&self) -> &Path {
        &self.home
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        self.kill();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn next_control(stream: &mut UnixStream) -> ServerMsg {
    loop {
        match read_frame::<_, ServerMsg>(stream).unwrap() {
            Some(Frame::Control(msg)) => return msg,
            Some(Frame::Data(_)) => {}
            None => panic!("connection closed"),
        }
    }
}

/// Reads session lists from a watching connection until one satisfies `want`.
fn sessions_until(
    stream: &mut UnixStream,
    want: impl Fn(&[SessionInfo]) -> bool,
) -> Vec<SessionInfo> {
    loop {
        if let ServerMsg::Sessions { sessions } = next_control(stream) {
            if want(&sessions) {
                return sessions;
            }
        }
    }
}

fn create(watch: &mut UnixStream, cwd: &Path) -> String {
    let cwd = Some(cwd.to_str().unwrap().to_string());
    create_in(watch, cwd, None)
}

fn create_in(watch: &mut UnixStream, cwd: Option<String>, pane_of: Option<String>) -> String {
    write_control(watch, &ClientMsg::Create { cwd, pane_of }).unwrap();
    loop {
        if let ServerMsg::Created { session } = next_control(watch) {
            return session;
        }
    }
}

fn attach(stream: &mut UnixStream, id: &str) -> (Option<u32>, bool) {
    let msg = ClientMsg::Attach {
        session: id.into(),
        cols: 80,
        rows: 24,
    };
    write_control(stream, &msg).unwrap();
    match next_control(stream) {
        ServerMsg::Attached { pid, started, .. } => (pid, started),
        other => panic!("expected Attached, got {other:?}"),
    }
}

/// Reads until the accumulated terminal output contains `needle`, and returns it.
fn read_until(stream: &mut UnixStream, needle: &str) -> String {
    let mut seen = String::new();
    while !seen.contains(needle) {
        match read_frame::<_, ServerMsg>(stream).unwrap() {
            Some(Frame::Data(bytes)) => seen.push_str(&String::from_utf8_lossy(&bytes)),
            Some(Frame::Control(msg)) => panic!("unexpected {msg:?} while waiting for {needle}"),
            None => panic!("connection closed while waiting for {needle}; saw {seen:?}"),
        }
    }
    seen
}

#[test]
fn session_outlives_client_and_replays() {
    let env = Env::new("replay");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    assert!(sessions_until(&mut watch, |_| true).is_empty());
    let id = create(&mut watch, env.work());

    let mut first = env.connect();
    let (pid, started) = attach(&mut first, &id);
    assert!(started);
    // The arithmetic keeps the echoed command line from matching the needle.
    write_data(&mut first, b"echo marker-$((40+2))\n").unwrap();
    read_until(&mut first, "marker-42");
    drop(first);

    let mut second = env.connect();
    let (pid_again, started) = attach(&mut second, &id);
    assert!(!started, "reattach must reuse the running process");
    assert_eq!(pid, pid_again);
    read_until(&mut second, "marker-42");

    // The shell exiting closes the session for good.
    write_data(&mut second, b"exit\n").unwrap();
    match next_control(&mut second) {
        ServerMsg::Exited { code, .. } => assert_eq!(code, Some(0)),
        other => panic!("expected Exited, got {other:?}"),
    }
    sessions_until(&mut watch, |s| s.is_empty());
    write_control(
        &mut second,
        &ClientMsg::Attach {
            session: id,
            cols: 80,
            rows: 24,
        },
    )
    .unwrap();
    assert!(matches!(next_control(&mut second), ServerMsg::Error { .. }));
}

#[test]
fn restart_restores_directory_history_and_claude() {
    let mut env = Env::new("restore");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let id = create(&mut watch, &env.work().join("work"));
    let other = create(&mut watch, env.work());

    let mut term = env.connect();
    attach(&mut term, &id);
    write_data(&mut term, b"echo marker-$((40+2))\n").unwrap();
    read_until(&mut term, "marker-42");
    write_data(&mut term, b"cd sub && claude\n").unwrap();
    sessions_until(&mut watch, |s| {
        let s = &s[0];
        s.cwd.ends_with("/work/sub")
            && s.command.is_some()
            && s.claude
                .as_ref()
                .is_some_and(|c| c.session_id == "11111111-aaaa")
    });

    env.kill();
    env.start();

    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let sessions = sessions_until(&mut watch, |_| true);
    assert_eq!(sessions.len(), 2);
    assert_eq!(sessions[0].id, id);
    assert!(
        !sessions[0].running,
        "nothing is started until it is attached"
    );
    assert!(sessions[0].cwd.ends_with("/work/sub"));
    assert_eq!(
        sessions[0].claude.as_ref().unwrap().session_id,
        "11111111-aaaa"
    );
    assert_eq!(sessions[1].id, other);
    assert!(sessions[1].claude.is_none());

    let mut term = env.connect();
    let (_, started) = attach(&mut term, &id);
    assert!(started);
    // The old output, then the marker line, then the resumed conversation.
    let seen = read_until(&mut term, "resumed-11111111-aaaa-ok");
    let history = seen.find("marker-42").expect("history is replayed");
    let marker = seen.find("restored").expect("restore marker is shown");
    assert!(history < marker && marker < seen.find("resumed-").unwrap());
    sessions_until(&mut watch, |s| {
        s[0].running && s[0].claude.as_ref().is_some_and(|c| c.name.is_some())
    });

    // Closing forgets a session whether or not it is running.
    write_control(&mut watch, &ClientMsg::Close { session: id }).unwrap();
    write_control(&mut watch, &ClientMsg::Close { session: other }).unwrap();
    sessions_until(&mut watch, |s| s.is_empty());
    assert!(
        std::fs::read_dir(env.work().join("scrollback"))
            .unwrap()
            .next()
            .is_none()
    );
}

#[test]
fn first_run_starts_with_one_session() {
    let env = Env::new("fresh");
    // Env::new wrote an empty list; restart without one.
    let mut env = env;
    env.kill();
    std::fs::remove_file(env.work().join("sessions.json")).unwrap();
    env.start();
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let sessions = sessions_until(&mut watch, |_| true);
    assert_eq!(sessions.len(), 1);
    assert!(!sessions[0].running);
}

#[test]
fn lists_subagents_and_streams_a_feed() {
    let env = Env::new("feed");
    // Transcripts for the conversation id the stand-in claude reports.
    let project = env.work().join("claude/projects/-demo");
    let subagents = project.join("11111111-aaaa/subagents");
    std::fs::create_dir_all(&subagents).unwrap();
    std::fs::write(project.join("11111111-aaaa.jsonl"), "{}\n").unwrap();
    std::fs::write(
        subagents.join("agent-a1.meta.json"),
        r#"{"agentType":"Explore","description":"Audit the parser","spawnDepth":1}"#,
    )
    .unwrap();
    let transcript = subagents.join("agent-a1.jsonl");
    std::fs::write(
        &transcript,
        concat!(
            r#"{"type":"user","message":{"content":"go"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"Grep","input":{"pattern":"needle"}}]}}"#,
            "\n",
        ),
    )
    .unwrap();

    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let id = create(&mut watch, env.work());
    let mut term = env.connect();
    attach(&mut term, &id);
    write_data(&mut term, b"claude\n").unwrap();
    let sessions = sessions_until(&mut watch, |s| {
        s[0].claude.as_ref().is_some_and(|c| !c.agents.is_empty())
    });
    let agent = &sessions[0].claude.as_ref().unwrap().agents[0];
    // The stand-in claude reports itself idle, so its foreground agent cannot be running.
    assert_eq!(
        (agent.id.as_str(), agent.status.as_str()),
        ("a1", "stopped")
    );
    assert_eq!(agent.description.as_deref(), Some("Audit the parser"));
    assert_eq!(agent.activity.as_deref(), Some("Grep: needle"));

    let mut feed = env.connect();
    let follow = |agent: &str| ClientMsg::Follow {
        session: id.clone(),
        agent: agent.into(),
    };
    write_control(&mut feed, &follow("../../etc")).unwrap();
    assert!(matches!(next_control(&mut feed), ServerMsg::Error { .. }));
    write_control(&mut feed, &follow("a1")).unwrap();
    match next_control(&mut feed) {
        ServerMsg::Feed {
            reset: true,
            entries,
        } => {
            assert_eq!(entries.len(), 2);
            assert!(matches!(&entries[0], FeedEntry::Prompt { text, .. } if text == "go"));
            assert!(
                matches!(&entries[1], FeedEntry::Tool { summary, .. } if summary == "Grep: needle")
            );
        }
        other => panic!("expected the feed so far, got {other:?}"),
    }

    // New lines arrive as they are written.
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript)
        .unwrap();
    writeln!(file, r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"tu1","content":"3 matches"}}]}}}}"#).unwrap();
    match next_control(&mut feed) {
        ServerMsg::Feed {
            reset: false,
            entries,
        } => assert_eq!(
            entries,
            vec![FeedEntry::Result {
                id: "tu1".into(),
                text: "3 matches".into(),
                error: false
            }]
        ),
        other => panic!("expected one new entry, got {other:?}"),
    }
}

#[test]
fn hook_events_mark_a_session_as_waiting() {
    let env = Env::new("hook");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let id = create(&mut watch, env.work());
    let mut term = env.connect();
    attach(&mut term, &id);
    write_data(&mut term, b"claude\n").unwrap();
    sessions_until(&mut watch, |s| s[0].claude.is_some());

    // Runs the real hook script the way Claude Code would, inside that session.
    let hook = |event: &str| {
        use std::io::Write;
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../../hooks/paddock-hook");
        let mut child = Command::new(script)
            .env("PADDOCK_HOME", env.work())
            .env("PADDOCK_SESSION", &id)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(event.as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success());
    };
    let waiting = |s: &[SessionInfo]| s[0].claude.as_ref().and_then(|c| c.waiting.clone());

    hook(
        r#"{"hook_event_name":"Notification","notification_type":"permission_prompt","message":"Claude needs your permission to use Bash"}"#,
    );
    let sessions = sessions_until(&mut watch, |s| waiting(s).is_some());
    assert_eq!(
        waiting(&sessions).as_deref(),
        Some("Claude needs your permission to use Bash")
    );

    // The tool ran, so the prompt is gone.
    hook(r#"{"hook_event_name":"PostToolUse","tool_name":"Bash"}"#);
    sessions_until(&mut watch, |s| {
        s[0].claude.is_some() && waiting(s).is_none()
    });
}

#[test]
fn workers_are_spawned_steered_and_reported() {
    let env = Env::new("worker");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let parent = create(&mut watch, env.work());

    // The command a coordinating Claude Code would run inside the parent session.
    let paddock = |args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_paddock"))
            .args(args)
            .env("PADDOCK_HOME", env.work())
            .env("PADDOCK_SESSION", &parent)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        (
            out.status.code(),
            text,
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    };

    let (code, out, err) = paddock(&[
        "spawn",
        "--name",
        "painter",
        "paint the shed",
        "--",
        "--model",
        "haiku",
    ]);
    assert_eq!(code, Some(0), "{err}");
    let worker = out.trim().to_string();

    // It runs at once, with nobody attached, and is listed under its parent.
    let sessions = sessions_until(&mut watch, |s| {
        s.iter()
            .any(|x| x.id == worker && x.running && x.claude.is_some())
    });
    let info = sessions.iter().find(|x| x.id == worker).unwrap();
    assert_eq!(info.parent.as_deref(), Some(parent.as_str()));
    assert_eq!(info.name.as_deref(), Some("painter"));

    let (code, out, err) = paddock(&["wait", &worker, "--timeout", "20"]);
    assert_eq!(code, Some(0), "{out}{err}");
    assert!(out.contains(&format!("worker {worker}: done")), "{out}");
    assert!(out.contains("report: model=haiku"), "{out}");

    let (_, out, _) = paddock(&["list"]);
    assert!(out.contains(&worker) && out.contains("painter"), "{out}");

    // A person, or the coordinator, can talk to it directly.
    let mut term = env.connect();
    let (_, started) = attach(&mut term, &worker);
    assert!(!started);
    let (code, _, err) = paddock(&["send", &worker, "hello-worker"]);
    assert_eq!(code, Some(0), "{err}");
    let seen = read_until(&mut term, "hello-worker");
    assert!(seen.contains("task-received: paint the shed"), "{seen}");

    let (code, _, _) = paddock(&["close", &worker]);
    assert_eq!(code, Some(0));
    sessions_until(&mut watch, |s| s.iter().all(|x| x.id != worker));
    let (code, _, err) = paddock(&["send", &worker, "anyone?"]);
    assert_eq!(code, Some(1));
    assert!(err.contains("not running"), "{err}");
}

#[test]
fn a_worker_can_get_its_own_worktree_and_handoff() {
    let env = Env::new("tree");
    let repo = env.work().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let ok = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    };
    git(&["init", "-q"]);
    git(&["commit", "-q", "--allow-empty", "-m", "start"]);
    let note = env.work().join("note.md");
    std::fs::write(&note, "# PROJ-7\nMake the button blue.\n").unwrap();

    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let parent = create(&mut watch, &repo);
    let paddock = |args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_paddock"))
            .args(args)
            .current_dir(&repo)
            .env("PADDOCK_HOME", env.work())
            .env("PADDOCK_SESSION", &parent)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        (
            out.status.code(),
            text,
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    };

    // A lesson from an earlier worker, kept in the repository.
    let (code, _, err) = paddock(&["lesson", "add", "Never paint it red."]);
    assert_eq!(code, Some(0), "{err}");
    let kept = std::fs::read_to_string(repo.join(".paddock/lessons.md")).unwrap();
    assert!(kept.contains("\n- Never paint it red.\n"), "{kept}");

    let (code, out, err) = paddock(&[
        "spawn",
        "--worktree",
        "feature/PROJ-7",
        "--handoff",
        note.to_str().unwrap(),
    ]);
    assert_eq!(code, Some(0), "{err}");
    let worker = out.trim().to_string();

    // A sibling folder of the repository, on the new branch, holding the note.
    let tree = env.work().join("repo-feature-PROJ-7");
    assert_eq!(
        std::fs::read_to_string(tree.join("handoff.md")).unwrap(),
        "# PROJ-7\nMake the button blue.\n"
    );
    let head =
        std::fs::read_to_string(repo.join(".git/worktrees/repo-feature-PROJ-7/HEAD")).unwrap();
    assert_eq!(head.trim(), "ref: refs/heads/feature/PROJ-7");

    let sessions = sessions_until(&mut watch, |s| {
        s.iter()
            .any(|x| x.id == worker && x.branch.is_some() && x.claude.is_some())
    });
    let info = sessions.iter().find(|x| x.id == worker).unwrap();
    assert_eq!(info.name.as_deref(), Some("feature/PROJ-7"));
    assert_eq!(info.branch.as_deref(), Some("feature/PROJ-7"));
    assert!(info.cwd.ends_with("/repo-feature-PROJ-7"), "{}", info.cwd);
    // The worktree is a sibling folder, but it belongs to the repository.
    let project = info.project.as_deref().unwrap();
    assert!(project.ends_with("/repo"), "{project}");
    let coordinator = sessions.iter().find(|x| x.id == parent).unwrap();
    assert_eq!(coordinator.project.as_deref(), Some(project));
    let mut term = env.connect();
    attach(&mut term, &worker);
    // The new worker is also given the lesson and asked what slowed it down.
    let seen = read_until(&mut term, "Friction");
    assert!(seen.contains("task-received: Read handoff.md"), "{seen}");
    assert!(seen.contains("- Never paint it red."), "{seen}");

    // Asking again for the same branch reuses the worktree.
    // Sandboxed, it may also write the repository's git data, to commit.
    let (code, out, err) = paddock(&[
        "spawn",
        "--sandbox",
        "--worktree",
        "feature/PROJ-7",
        "second look",
    ]);
    assert_eq!(code, Some(0), "{err}");
    let second = out.trim().to_string();
    let mut term = env.connect();
    attach(&mut term, &second);
    let seen = read_until(&mut term, "task-received: second look");
    // The order of the settings' keys is not fixed.
    assert!(seen.contains(r#"settings-received: {"sandbox":{"#), "{seen}");
    assert!(seen.contains(r#""allowUnsandboxedCommands":false"#), "{seen}");
    assert!(seen.contains(r#""enabled":true"#), "{seen}");
    assert!(seen.contains(r#"repo/.git""#), "{seen}");
    // zsh's here-document files, which the sandbox would otherwise refuse.
    if cfg!(target_os = "macos") {
        assert!(seen.contains(r#""/tmp/zsh*""#), "{seen}");
    }
    assert!(seen.contains("mode-received: acceptEdits"), "{seen}");

    // Uncommitted work keeps the worktree; a clean one is removed with its worker.
    std::fs::write(tree.join("wip.txt"), "half done").unwrap();
    let (code, _, err) = paddock(&["close", "--remove-worktree", &worker]);
    assert_eq!(code, Some(1));
    assert!(err.contains("kept") && tree.exists(), "{err}");
    std::fs::remove_file(tree.join("wip.txt")).unwrap();
    let (code, _, err) = paddock(&["close", "--remove-worktree", &second]);
    assert_eq!(code, Some(0), "{err}");
    assert!(!tree.exists());
    sessions_until(&mut watch, |s| {
        s.iter().all(|x| x.id != worker && x.id != second)
    });
}

#[test]
fn extra_terminals_belong_to_a_session_and_outlive_it() {
    let env = Env::new("panes");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let host = create(&mut watch, env.work());
    let first = create_in(&mut watch, None, Some(host.clone()));
    // Split from an extra terminal: it joins the same session.
    let second = create_in(&mut watch, None, Some(first.clone()));

    let owner = |sessions: &[SessionInfo], id: &str| {
        sessions
            .iter()
            .find(|s| s.id == id)
            .unwrap()
            .pane_of
            .clone()
    };
    // The lists announcing them were read past while waiting for their ids.
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let sessions = sessions_until(&mut watch, |s| s.len() == 3);
    assert_eq!(owner(&sessions, &host), None);
    assert_eq!(owner(&sessions, &first), Some(host.clone()));
    assert_eq!(owner(&sessions, &second), Some(host.clone()));

    // Each is a terminal of its own.
    let mut term = env.connect();
    let (_, started) = attach(&mut term, &second);
    assert!(started);
    write_data(&mut term, b"echo pane-$((40+2))\n").unwrap();
    read_until(&mut term, "pane-42");

    // Closing the original leaves the others, the first now standing for the session.
    write_control(
        &mut watch,
        &ClientMsg::Close {
            session: host.clone(),
        },
    )
    .unwrap();
    let sessions = sessions_until(&mut watch, |s| s.len() == 2);
    assert_eq!(owner(&sessions, &first), None);
    assert_eq!(owner(&sessions, &second), Some(first.clone()));
}

#[test]
fn renaming_a_coordinator_renames_its_session_and_tells_its_workers() {
    let env = Env::new("rename");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let parent = create(&mut watch, env.work());
    let mut term = env.connect();
    attach(&mut term, &parent);
    write_data(&mut term, b"claude\n").unwrap();
    sessions_until(&mut watch, |s| {
        s.iter().any(|x| x.id == parent && x.claude.is_some())
    });

    let out = Command::new(env!("CARGO_BIN_EXE_paddock"))
        .args(["spawn", "--name", "helper", "do the thing"])
        .env("PADDOCK_HOME", env.work())
        .env("PADDOCK_SESSION", &parent)
        .output()
        .unwrap();
    let worker = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let sessions = sessions_until(&mut watch, |s| {
        s.iter().any(|x| x.id == worker && x.claude.is_some())
    });
    // A name Claude Code made up does not replace anything.
    assert_eq!(sessions.iter().find(|x| x.id == parent).unwrap().name, None);
    let mut worker_term = env.connect();
    attach(&mut worker_term, &worker);

    // What /rename does: Claude Code rewrites its own session file.
    let coordinator = sessions.iter().find(|x| x.id == parent).unwrap();
    let conversation = &coordinator.claude.as_ref().unwrap().session_id;
    let dir = env.work().join("claude/sessions");
    let file = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            std::fs::read_to_string(p)
                .unwrap()
                .contains(conversation.as_str())
        })
        .unwrap();
    let renamed = std::fs::read_to_string(&file).unwrap().replace(
        r#""name":"fake""#,
        r#""name":"release train","nameSource":"user""#,
    );
    std::fs::write(&file, renamed).unwrap();

    let sessions = sessions_until(&mut watch, |s| {
        s.iter().any(|x| x.id == parent && x.name.is_some())
    });
    let coordinator = sessions.iter().find(|x| x.id == parent).unwrap();
    assert_eq!(coordinator.name.as_deref(), Some("release train"));
    let told = read_until(&mut worker_term, "no reply is needed");
    assert!(
        told.contains(r#"renamed to "release train" (it was "fake")"#),
        "{told}"
    );

    // And the other way: renaming the worker tells its coordinator.
    let conversation = sessions.iter().find(|x| x.id == worker).unwrap();
    let conversation = &conversation.claude.as_ref().unwrap().session_id;
    let file = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            std::fs::read_to_string(p)
                .unwrap()
                .contains(conversation.as_str())
        })
        .unwrap();
    let renamed = std::fs::read_to_string(&file).unwrap().replace(
        r#""name":"fake""#,
        r#""name":"shed painter","nameSource":"user""#,
    );
    std::fs::write(&file, renamed).unwrap();
    let told = read_until(&mut term, "no reply is needed");
    assert!(
        told.contains(&format!(
            r#"your worker {worker} has been renamed to "shed painter""#
        )),
        "{told}"
    );
    let sessions = sessions_until(&mut watch, |s| {
        s.iter()
            .any(|x| x.id == worker && x.name.as_deref() == Some("shed painter"))
    });
    let renamed = sessions.iter().find(|x| x.id == worker).unwrap();
    assert_eq!(renamed.parent.as_deref(), Some(parent.as_str()));
}

fn describe(stream: &mut UnixStream, id: &str, name: Option<&str>, color: Option<&str>) {
    let msg = ClientMsg::Describe {
        session: id.into(),
        name: name.map(String::from),
        color: color.map(String::from),
    };
    write_control(stream, &msg).unwrap();
}

/// The session list as a client that connects now is told it.
fn listed(env: &Env) -> Vec<SessionInfo> {
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    sessions_until(&mut watch, |_| true)
}

fn refusal(stream: &mut UnixStream) -> String {
    match next_control(stream) {
        ServerMsg::Error { message } => message,
        other => panic!("expected Error, got {other:?}"),
    }
}

#[test]
fn a_session_is_named_and_coloured_and_stays_so() {
    let mut env = Env::new("describe");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let id = create(&mut watch, env.work());
    let pane = create_in(&mut watch, None, Some(id.clone()));
    let look = |sessions: &[SessionInfo], id: &str| {
        let s = sessions.iter().find(|x| x.id == id).unwrap();
        (s.name.clone(), s.color.clone())
    };
    let is = |name: Option<&str>, color: Option<&str>| {
        (name.map(String::from), color.map(String::from))
    };

    // Both at once; the name is trimmed.
    let mut control = env.connect();
    describe(&mut control, &id, Some("  build logs \n"), Some("green"));
    let sessions = sessions_until(&mut watch, |s| look(s, &id).1.is_some());
    assert_eq!(look(&sessions, &id), is(Some("build logs"), Some("green")));
    assert_eq!(look(&sessions, &pane), is(None, None));

    // One at a time: the other is left alone.
    describe(&mut control, &id, None, Some("pink"));
    let sessions = sessions_until(&mut watch, |s| look(s, &id).1.as_deref() == Some("pink"));
    assert_eq!(look(&sessions, &id), is(Some("build logs"), Some("pink")));
    describe(&mut control, &id, Some("server"), None);
    let sessions = sessions_until(&mut watch, |s| look(s, &id).0.as_deref() == Some("server"));
    assert_eq!(look(&sessions, &id), is(Some("server"), Some("pink")));

    // An extra terminal has its own.
    describe(&mut control, &pane, Some("tests"), Some("blue"));
    let sessions = sessions_until(&mut watch, |s| look(s, &pane).0.is_some());
    assert_eq!(look(&sessions, &pane), is(Some("tests"), Some("blue")));
    assert_eq!(look(&sessions, &id), is(Some("server"), Some("pink")));

    // A colour that is not one of the eight is refused, and with it the name
    // that came along.
    describe(&mut control, &id, Some("other"), Some("mauve"));
    assert!(refusal(&mut control).contains("mauve"));
    describe(&mut control, &id, None, Some("#ff0000"));
    refusal(&mut control);
    describe(&mut control, "nope", Some("x"), None);
    assert!(refusal(&mut control).contains("no session nope"));
    assert_eq!(look(&listed(&env), &id), is(Some("server"), Some("pink")));

    // A long name is cut.
    describe(&mut control, &pane, Some(&"é".repeat(200)), None);
    let sessions = sessions_until(&mut watch, |s| {
        look(s, &pane).0.is_some_and(|name| name.starts_with('é'))
    });
    assert_eq!(look(&sessions, &pane).0, Some("é".repeat(60)));

    // Kept with the session list, so a daemon that starts again knows them.
    let saved = std::fs::read_to_string(env.work().join("sessions.json")).unwrap();
    assert!(saved.contains(r#""name": "server""#), "{saved}");
    assert!(saved.contains(r#""color": "pink""#), "{saved}");
    drop((watch, control));
    env.kill();
    env.start();
    let sessions = listed(&env);
    assert_eq!(look(&sessions, &id), is(Some("server"), Some("pink")));
    assert_eq!(look(&sessions, &pane).1, Some("blue".into()));

    // Empty clears, each on its own.
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let mut control = env.connect();
    describe(&mut control, &id, None, Some(""));
    let sessions = sessions_until(&mut watch, |s| look(s, &id).1.is_none());
    assert_eq!(look(&sessions, &id), is(Some("server"), None));
    describe(&mut control, &id, Some("   "), None);
    let sessions = sessions_until(&mut watch, |s| look(s, &id).0.is_none());
    assert_eq!(look(&sessions, &id), is(None, None));
    assert_eq!(look(&sessions, &pane).1, Some("blue".into()));
}

#[test]
fn a_name_given_in_the_app_holds_until_claude_code_is_renamed_again() {
    let env = Env::new("rename-app");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let id = create(&mut watch, env.work());
    let mut term = env.connect();
    attach(&mut term, &id);
    write_data(&mut term, b"claude\n").unwrap();
    sessions_until(&mut watch, |s| s.iter().any(|x| x.claude.is_some()));
    let name_of = |sessions: &[SessionInfo]| sessions[0].name.clone();

    // What /rename does: Claude Code rewrites its own session file.
    let dir = env.work().join("claude/sessions");
    let file = std::fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
    let rename = |from: &str, to: &str| {
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains(from), "{text}");
        std::fs::write(&file, text.replace(from, to)).unwrap();
    };
    rename(r#""name":"fake""#, r#""name":"release train","nameSource":"user""#);
    sessions_until(&mut watch, |s| name_of(s).as_deref() == Some("release train"));

    // Claude Code goes on reporting its own name; the one given here stays.
    let mut control = env.connect();
    describe(&mut control, &id, Some("mine"), None);
    sessions_until(&mut watch, |s| name_of(s).as_deref() == Some("mine"));
    std::thread::sleep(Duration::from_millis(2500));
    assert_eq!(name_of(&listed(&env)).as_deref(), Some("mine"));
    // Cleared here, it is not brought back either: the app falls back on
    // what Claude Code calls the conversation.
    describe(&mut control, &id, Some(""), None);
    sessions_until(&mut watch, |s| name_of(s).is_none());
    std::thread::sleep(Duration::from_millis(2500));
    let sessions = listed(&env);
    assert_eq!(name_of(&sessions), None);
    let claude = sessions[0].claude.as_ref().unwrap();
    assert_eq!(claude.name.as_deref(), Some("release train"));

    // A later /rename is news again.
    rename("release train", "night train");
    sessions_until(&mut watch, |s| name_of(s).as_deref() == Some("night train"));
}

#[test]
fn a_trust_question_shows_as_waiting_for_the_user() {
    let env = Env::new("trust");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let id = create(&mut watch, env.work());
    let mut term = env.connect();
    attach(&mut term, &id);
    // Something in front that is not a Claude Code the daemon can see,
    // ending its output the way the trust dialog does.
    write_data(&mut term, b"printf 'Yes, I trust this %s\\n' folder; cat\n").unwrap();
    let sessions = sessions_until(&mut watch, |s| s.iter().any(|x| x.id == id && x.asking.is_some()));
    let info = sessions.iter().find(|x| x.id == id).unwrap();
    assert!(info.asking.as_deref().unwrap().contains("trust"));

    // Answered: the program goes away and so does the flag.
    write_data(&mut term, b"\x04").unwrap();
    sessions_until(&mut watch, |s| s.iter().any(|x| x.id == id && x.asking.is_none()));
}

#[test]
fn a_daemon_is_replaced_in_place_without_ending_its_sessions() {
    let env = Env::new("upgrade");
    let mut watch = env.connect();
    write_control(&mut watch, &ClientMsg::Watch).unwrap();
    let id = create(&mut watch, env.work());
    let idle = create(&mut watch, env.work());

    let mut term = env.connect();
    let (pid, _) = attach(&mut term, &id);
    write_data(&mut term, b"KEPT=before-$((1+1)); echo shown-$((40+2))\n").unwrap();
    read_until(&mut term, "shown-42");
    // A second running session that nobody is looking at.
    let mut other = env.connect();
    let (idle_pid, _) = attach(&mut other, &idle);
    drop(other);
    describe(&mut watch, &idle, Some("side job"), Some("orange"));
    sessions_until(&mut watch, |s| s.iter().any(|x| x.color.is_some()));

    // A binary that cannot take over is refused, and nothing changes.
    let mut control = env.connect();
    let upgrade = |daemon: &str| ClientMsg::Upgrade {
        daemon: daemon.into(),
    };
    write_control(&mut control, &upgrade("false")).unwrap();
    match next_control(&mut control) {
        ServerMsg::Error { message } => assert!(message.contains("cannot take over"), "{message}"),
        other => panic!("expected Error, got {other:?}"),
    }
    assert!(!env.work().join("handoff.json").exists());
    write_data(&mut term, b"echo still-$((1+2))\n").unwrap();
    read_until(&mut term, "still-3");

    // Something that speaks up while the daemon is being replaced.
    write_data(&mut term, b"(sleep 1; echo late-$((5+5))) &\n").unwrap();
    write_control(&mut control, &upgrade(env!("CARGO_BIN_EXE_paddock-daemon"))).unwrap();
    // Every connection is closed by the old daemon going away.
    while let Ok(Some(_)) = read_frame::<_, ServerMsg>(&mut control) {}
    while let Ok(Some(_)) = read_frame::<_, ServerMsg>(&mut term) {}

    // The new one is on the same socket, with the same processes.
    let mut term = env.connect();
    let (pid_again, started) = attach(&mut term, &id);
    assert!(!started, "the shell must not have been started again");
    assert_eq!(pid, pid_again);
    let seen = read_until(&mut term, "late-10");
    assert!(seen.contains("shown-42"), "{seen}");
    assert!(!seen.contains("restored"), "{seen}");
    write_data(&mut term, b"echo $KEPT\n").unwrap();
    read_until(&mut term, "before-2");
    assert!(!env.work().join("handoff.json").exists());

    let mut other = env.connect();
    let (idle_again, started) = attach(&mut other, &idle);
    assert!(!started);
    assert_eq!(idle_pid, idle_again);
    // What the user called it came along.
    let kept = listed(&env);
    let kept = kept.iter().find(|x| x.id == idle).unwrap();
    assert_eq!(kept.name.as_deref(), Some("side job"));
    assert_eq!(kept.color.as_deref(), Some("orange"));

    // The shell is still the daemon's own child: its exit code is known.
    write_data(&mut term, b"exit 7\n").unwrap();
    loop {
        match read_frame::<_, ServerMsg>(&mut term).unwrap() {
            Some(Frame::Control(ServerMsg::Exited { code, .. })) => {
                assert_eq!(code, Some(7));
                break;
            }
            Some(_) => {}
            None => panic!("connection closed before the exit was reported"),
        }
    }

    // And it can be replaced again.
    let mut control = env.connect();
    write_control(&mut control, &upgrade(env!("CARGO_BIN_EXE_paddock-daemon"))).unwrap();
    while let Ok(Some(_)) = read_frame::<_, ServerMsg>(&mut control) {}
    let mut other = env.connect();
    let (idle_third, started) = attach(&mut other, &idle);
    assert!(!started);
    assert_eq!(idle_pid, idle_third);
}
