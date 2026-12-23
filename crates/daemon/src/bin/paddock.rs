//! `paddock`: start and steer Paddock worker sessions from a shell. Meant for a
//! Claude Code session acting as coordinator, and usable by hand.

use paddock_proto::{
    ClientMsg, Frame, PROTOCOL, ServerMsg, SessionInfo, read_frame, socket_path, write_control,
};
use std::io::Read;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

#[path = "../cli/lessons.rs"]
mod lessons;
#[path = "../cli/review.rs"]
mod review;

const USAGE: &str = "\
paddock: workers for Paddock

  paddock spawn [--name NAME] [--cwd DIR] TASK [-- CLAUDE_ARGS...]
      Start a worker: a new Paddock session running Claude Code on TASK.
      Prints the worker's id. The person can watch it and talk to it directly.
  paddock spawn --worktree BRANCH [--base REF] [--handoff FILE] [TASK] [-- ...]
      Start the worker in its own git worktree: a sibling folder of the
      repository named <repo>-<branch>, on BRANCH (created from REF, or from
      the current commit, if it does not exist). --handoff copies FILE there
      as handoff.md (a FILE of - reads standard input); the worker is then
      told to read it, so TASK may be left out.
  paddock spawn --sandbox [--allow-write DIR]... (with any of the above)
      Run the worker with Claude Code's sandbox on: its shell commands can
      write only inside its folder (and DIRs you allow), new network hosts
      need the person's approval, and it cannot retry a command outside the
      sandbox. Shell commands and file edits in its folder then run without
      asking. In a worktree, the repository's git data is writable so it can
      commit.
  paddock wait ID... [--timeout SECONDS]
      Wait until each worker has finished its turn, then print its final
      message and what went on in its run (as `paddock review` does).
      Default timeout 540; exits 2 if any is still working.
  paddock status ID...
      Print each worker's state, and its final message if it has one.
  paddock send ID MESSAGE
      Type MESSAGE into a worker, as a follow-up prompt.
  paddock list [--all]
      List the workers of this session (or every session).
  paddock close [--remove-worktree] ID...
      End workers and remove them. With --remove-worktree, also remove each
      one's git worktree, unless it has uncommitted work. Branches are kept.
  paddock review ID...
      Print what went on in each worker's run, from its transcript: prompts
      it needed after its task, actions the person declined, failed tool
      calls, time and tokens. Material for lessons.
  paddock lesson add TEXT | list | remove NUMBER...
      Lessons for this project's workers, kept one per line in
      .paddock/lessons.md at the top of the repository. `spawn` gives the
      most recent ones to every new worker (not with --no-lessons) and asks
      it to end its report with what slowed it down.";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match run(&args) {
        Ok(code) => code,
        Err(message) => {
            eprintln!("paddock: {message}");
            1
        }
    };
    std::process::exit(code);
}

fn connect() -> Result<UnixStream, String> {
    let mut stream = UnixStream::connect(socket_path())
        .map_err(|e| format!("cannot reach the Paddock daemon: {e}"))?;
    match next(&mut stream)? {
        ServerMsg::Hello { protocol, .. } if protocol == PROTOCOL => Ok(stream),
        ServerMsg::Hello { protocol, .. } => Err(format!(
            "the daemon speaks protocol {protocol}, this paddock speaks {PROTOCOL}; restart the daemon"
        )),
        other => Err(format!("unexpected greeting: {other:?}")),
    }
}

/// Connects again after the daemon went away, giving a new one time to come up.
fn reconnect() -> Result<UnixStream, String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match connect() {
            Ok(stream) => return Ok(stream),
            Err(e) if Instant::now() >= deadline => return Err(e),
            Err(_) => std::thread::sleep(Duration::from_millis(200)),
        }
    }
}

fn next(stream: &mut UnixStream) -> Result<ServerMsg, String> {
    loop {
        match read_frame::<_, ServerMsg>(stream).map_err(|e| e.to_string())? {
            Some(Frame::Control(msg)) => return Ok(msg),
            Some(Frame::Data(_)) => {}
            None => return Err("the daemon closed the connection".into()),
        }
    }
}

fn ask(stream: &mut UnixStream, msg: &ClientMsg) -> Result<ServerMsg, String> {
    write_control(stream, msg).map_err(|e| e.to_string())?;
    match next(stream)? {
        ServerMsg::Error { message } => Err(message),
        reply => Ok(reply),
    }
}

/// A worker's state, final message and pending prompt.
fn status(
    stream: &mut UnixStream,
    id: &str,
) -> Result<(String, Option<String>, Option<String>), String> {
    write_control(stream, &ClientMsg::Status { session: id.into() }).map_err(|e| e.to_string())?;
    loop {
        match next(stream)? {
            ServerMsg::Worker {
                state,
                report,
                waiting,
                ..
            } => return Ok((state, report, waiting)),
            ServerMsg::Error { message } => return Err(message),
            // Session lists arrive unasked once this connection has listed them.
            _ => {}
        }
    }
}

/// What went on in the run of the Claude Code in session `id`, from its transcript.
fn run_of(all: &[SessionInfo], id: &str) -> Result<String, String> {
    let conversation = all
        .iter()
        .find(|s| s.id == id)
        .ok_or_else(|| "no such session".to_string())?
        .claude
        .as_ref()
        .map(|c| c.session_id.clone())
        .ok_or_else(|| "Claude Code is not running in it".to_string())?;
    let path = review::transcript(&claude_dir(), &conversation)
        .ok_or_else(|| "its transcript was not found".to_string())?;
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    Ok(review::render(&review::review(&text)))
}

fn sessions(stream: &mut UnixStream) -> Result<Vec<SessionInfo>, String> {
    match ask(stream, &ClientMsg::Watch)? {
        ServerMsg::Sessions { sessions } => Ok(sessions),
        other => Err(format!("unexpected reply: {other:?}")),
    }
}

fn print_worker(id: &str, state: &str, report: Option<&str>, waiting: Option<&str>) {
    println!("== worker {id}: {state} ==");
    if let Some(prompt) = waiting {
        println!("waiting on the person: {prompt}");
    }
    if let Some(report) = report {
        println!("{report}");
    }
    println!();
}

/// Where Claude Code keeps its transcripts.
fn claude_dir() -> PathBuf {
    match std::env::var_os("CLAUDE_CONFIG_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".claude"),
    }
}

/// The folder a project's lessons belong to: the top of the repository `dir`
/// is in (the main one, for a worktree), or `dir` itself outside any.
fn project_root(dir: &Path) -> PathBuf {
    git(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .ok()
        .map(PathBuf::from)
        .filter(|common| common.file_name().is_some_and(|name| name == ".git"))
        .and_then(|common| common.parent().map(Path::to_path_buf))
        .or_else(|| git(dir, &["rev-parse", "--show-toplevel"]).ok().map(PathBuf::from))
        .unwrap_or_else(|| dir.to_path_buf())
}

/// Runs git in `dir`, returning its output, or its error text.
fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Paths of the repository's worktrees, the main one first.
fn worktrees(from: &Path) -> Result<Vec<PathBuf>, String> {
    let list = git(from, &["worktree", "list", "--porcelain"])
        .map_err(|e| format!("not in a git repository: {e}"))?;
    Ok(list
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .map(PathBuf::from)
        .collect())
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// Makes sure `branch` is checked out in a sibling folder of the repository,
/// `<repo>-<branch>`, creating the worktree (and the branch) if needed.
fn prepare_worktree(from: &Path, branch: &str, base: Option<&str>) -> Result<PathBuf, String> {
    let existing = worktrees(from)?;
    let main = existing.first().ok_or("git lists no worktrees")?;
    let repo = main
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("odd repository path")?;
    let safe: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '-'
            }
        })
        .collect();
    let path = main.with_file_name(format!("{repo}-{safe}"));

    if existing.iter().any(|tree| same_path(tree, &path)) {
        return Ok(path);
    }
    if path.exists() {
        return Err(format!(
            "{} exists and is not a worktree of this repository",
            path.display()
        ));
    }
    let target = path.to_str().ok_or("odd worktree path")?;
    let known = git(
        from,
        &[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .is_ok();
    if known {
        git(from, &["worktree", "add", target, branch])?;
    } else {
        let mut args = vec!["worktree", "add", "-b", branch, target];
        args.extend(base);
        git(from, &args)?;
    }
    Ok(path)
}

/// Splits off `--flag VALUE` pairs, leaving the positional arguments.
fn take_flag(args: &mut Vec<String>, flag: &str) -> Result<Option<String>, String> {
    let Some(at) = args.iter().position(|a| a == flag) else {
        return Ok(None);
    };
    if at + 1 >= args.len() {
        return Err(format!("{flag} needs a value"));
    }
    args.remove(at);
    Ok(Some(args.remove(at)))
}

/// Removes a flag that takes no value. True if it was there.
fn take_switch(args: &mut Vec<String>, flag: &str) -> bool {
    let before = args.len();
    args.retain(|a| a != flag);
    args.len() != before
}

/// Claude Code arguments that confine a worker to `dir`.
///
/// The sandbox covers shell commands only; file edits are held to the folder
/// by the acceptEdits mode, which still asks about edits outside it.
fn sandbox_args(dir: &Path, allow_write: &[String]) -> Result<Vec<String>, String> {
    let mut writable = Vec::new();
    for extra in allow_write {
        let path = std::fs::canonicalize(extra)
            .map_err(|e| format!("--allow-write {extra}: {e}"))?;
        writable.push(path.to_string_lossy().into_owned());
    }
    // A worktree keeps its commits in the main repository's git folder, which
    // is outside the worktree: without this the worker could not commit.
    if let Ok(common) = git(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"]) {
        let common = PathBuf::from(common);
        let inside = std::fs::canonicalize(dir)
            .map(|dir| common.starts_with(dir))
            .unwrap_or(false);
        if !inside && !common.as_os_str().is_empty() {
            writable.push(common.to_string_lossy().into_owned());
        }
    }
    // zsh keeps the text of a here-document in a file named /tmp/zshXXXXXX,
    // whatever TMPDIR says, and the sandbox does not let commands write in
    // /tmp: without this every `<<EOF` in a worker fails.
    if cfg!(target_os = "macos") {
        writable.push("/tmp/zsh*".into());
        writable.push("/private/tmp/zsh*".into());
    }
    let settings = serde_json::json!({
        "sandbox": {
            "enabled": true,
            "failIfUnavailable": true,
            "autoAllowBashIfSandboxed": true,
            "allowUnsandboxedCommands": false,
            "filesystem": { "allowWrite": writable },
        }
    });
    Ok(vec![
        "--settings".into(),
        settings.to_string(),
        "--permission-mode".into(),
        "acceptEdits".into(),
    ])
}

fn run(args: &[String]) -> Result<i32, String> {
    let Some((command, rest)) = args.split_first() else {
        println!("{USAGE}");
        return Ok(0);
    };
    let mut rest = rest.to_vec();
    match command.as_str() {
        "spawn" => {
            let claude_args = match rest.iter().position(|a| a == "--") {
                Some(at) => rest.split_off(at).split_off(1),
                None => Vec::new(),
            };
            let sandbox = take_switch(&mut rest, "--sandbox");
            let no_lessons = take_switch(&mut rest, "--no-lessons");
            let mut allow_write = Vec::new();
            while let Some(dir) = take_flag(&mut rest, "--allow-write")? {
                allow_write.push(dir);
            }
            if !sandbox && !allow_write.is_empty() {
                return Err("--allow-write only applies with --sandbox".into());
            }
            let mut name = take_flag(&mut rest, "--name")?;
            let worktree = take_flag(&mut rest, "--worktree")?;
            let base = take_flag(&mut rest, "--base")?;
            let handoff = take_flag(&mut rest, "--handoff")?;
            let mut dir = match take_flag(&mut rest, "--cwd")? {
                Some(dir) => PathBuf::from(dir),
                None => std::env::current_dir().map_err(|e| e.to_string())?,
            };
            let mut task = rest.join(" ");

            // Read before anything is created, so a bad path changes nothing.
            let handoff = match handoff.as_deref() {
                Some("-") => {
                    let mut text = String::new();
                    std::io::stdin()
                        .read_to_string(&mut text)
                        .map_err(|e| e.to_string())?;
                    Some(text)
                }
                Some(file) => Some(
                    std::fs::read_to_string(file)
                        .map_err(|e| format!("cannot read {file}: {e}"))?,
                ),
                None => None,
            };
            if task.trim().is_empty() && handoff.is_none() {
                return Err("spawn needs a task, or --handoff FILE".into());
            }

            // Read where the coordinator stands: a new worktree has no lessons file of its own.
            let brief = (!no_lessons).then(|| lessons::brief(&lessons::load(&project_root(&dir))));

            // Reach the daemon before creating anything on disk.
            let mut stream = connect()?;
            if let Some(branch) = &worktree {
                dir = prepare_worktree(&dir, branch, base.as_deref())?;
                name.get_or_insert_with(|| branch.clone());
                eprintln!("worktree {} on branch {branch}", dir.display());
            }
            if let Some(text) = handoff {
                let file = dir.join("handoff.md");
                std::fs::write(&file, text)
                    .map_err(|e| format!("cannot write {}: {e}", file.display()))?;
                let read_it = "Read handoff.md in this directory and carry out the work it describes. \
                               It is a note for you, not part of the project: do not commit it.";
                task = if task.trim().is_empty() {
                    read_it.to_string()
                } else {
                    format!("{task}\n\n{read_it}")
                };
            }

            if let Some(brief) = brief {
                task = format!("{task}\n\n{brief}");
            }

            let claude_args = if sandbox {
                let mut args = sandbox_args(&dir, &allow_write)?;
                // The caller's own arguments come last, so they win.
                args.extend(claude_args);
                args
            } else {
                claude_args
            };

            let parent = std::env::var("PADDOCK_SESSION").ok();
            let msg = ClientMsg::Spawn {
                parent,
                cwd: dir.to_str().map(str::to_string),
                name,
                task,
                claude_args,
            };
            match ask(&mut stream, &msg)? {
                ServerMsg::Created { session } => {
                    println!("{session}");
                    eprintln!(
                        "worker {session} started. `paddock wait {session}` prints its final message when it finishes."
                    );
                    Ok(0)
                }
                other => Err(format!("unexpected reply: {other:?}")),
            }
        }
        "wait" => {
            let timeout = match take_flag(&mut rest, "--timeout")? {
                Some(secs) => secs.parse::<u64>().map_err(|_| "--timeout takes seconds")?,
                None => 540,
            };
            if rest.is_empty() {
                return Err("wait needs at least one worker id".into());
            }
            let mut stream = connect()?;
            let deadline = Instant::now() + Duration::from_secs(timeout);
            let mut pending = rest;
            loop {
                let mut still = Vec::new();
                for id in pending {
                    let (state, report, _) = match status(&mut stream, &id) {
                        Ok(seen) => seen,
                        // The daemon may be being replaced by a newer one; it is back within moments.
                        Err(_) => {
                            stream = reconnect()?;
                            status(&mut stream, &id)?
                        }
                    };
                    if matches!(state.as_str(), "done" | "exited" | "stopped" | "gone") {
                        print_worker(&id, &state, report.as_deref(), None);
                        // The coordinator reads this without having to ask:
                        // it is what lessons are made from.
                        if state == "done" {
                            let run = sessions(&mut stream).and_then(|all| run_of(&all, &id));
                            if let Ok(run) = run {
                                println!("-- the run of {id} (`paddock review`) --\n{run}");
                            }
                        }
                    } else {
                        still.push(id);
                    }
                }
                pending = still;
                if pending.is_empty() {
                    return Ok(0);
                }
                if Instant::now() >= deadline {
                    for id in &pending {
                        let (state, _, waiting) = status(&mut stream, id)?;
                        print_worker(id, &state, None, waiting.as_deref());
                    }
                    eprintln!("paddock: timed out; run `paddock wait` again for the rest");
                    return Ok(2);
                }
                std::thread::sleep(Duration::from_secs(2));
            }
        }
        "status" => {
            if rest.is_empty() {
                return Err("status needs at least one worker id".into());
            }
            let mut stream = connect()?;
            for id in &rest {
                let (state, report, waiting) = status(&mut stream, id)?;
                print_worker(id, &state, report.as_deref(), waiting.as_deref());
            }
            Ok(0)
        }
        "send" => {
            let Some((id, message)) = rest.split_first() else {
                return Err("send needs a worker id and a message".into());
            };
            let text = message.join(" ");
            if text.trim().is_empty() {
                return Err("send needs a message".into());
            }
            let mut stream = connect()?;
            write_control(
                &mut stream,
                &ClientMsg::Input {
                    session: id.clone(),
                    text,
                },
            )
            .map_err(|e| e.to_string())?;
            // An error comes back at once; silence means it was typed in.
            let (state, _, _) = status(&mut stream, id)?;
            if matches!(state.as_str(), "stopped" | "gone") {
                return Err(format!("worker {id} is {state}"));
            }
            println!("sent to {id}");
            Ok(0)
        }
        "list" => {
            let all = rest.iter().any(|a| a == "--all");
            let me = std::env::var("PADDOCK_SESSION").ok();
            let mut stream = connect()?;
            let list = sessions(&mut stream)?;
            let mut shown = 0;
            for s in list
                .iter()
                .filter(|s| all || (me.is_some() && s.parent == me))
            {
                let (state, _, _) = status(&mut stream, &s.id)?;
                let name = s.name.as_deref().unwrap_or("-");
                println!("{}  {state:<8}  {name}  {}", s.id, s.cwd);
                shown += 1;
            }
            if shown == 0 {
                eprintln!("no workers");
            }
            Ok(0)
        }
        "close" => {
            let remove_worktree = match rest.iter().position(|a| a == "--remove-worktree") {
                Some(at) => {
                    rest.remove(at);
                    true
                }
                None => false,
            };
            if rest.is_empty() {
                return Err("close needs at least one worker id".into());
            }
            let mut stream = connect()?;
            let before = sessions(&mut stream)?;
            for id in &rest {
                write_control(
                    &mut stream,
                    &ClientMsg::Close {
                        session: id.clone(),
                    },
                )
                .map_err(|e| e.to_string())?;
            }
            // Read something back so the closes are processed before we go on.
            status(&mut stream, &rest[0])?;

            let mut code = 0;
            for id in rest.iter().filter(|_| remove_worktree) {
                let Some(dir) = before
                    .iter()
                    .find(|s| &s.id == id)
                    .map(|s| PathBuf::from(&s.cwd))
                else {
                    continue;
                };
                let removed = worktrees(&dir).and_then(|trees| {
                    let main = trees.first().ok_or("git lists no worktrees")?.clone();
                    let tree = trees
                        .iter()
                        .skip(1)
                        .find(|tree| dir.starts_with(tree) || same_path(tree, &dir))
                        .ok_or("it was not running in a linked worktree")?;
                    // Our own note would otherwise count as uncommitted work.
                    let _ = std::fs::remove_file(tree.join("handoff.md"));
                    // No --force: git refuses when there is uncommitted work.
                    git(
                        &main,
                        &["worktree", "remove", tree.to_str().unwrap_or_default()],
                    )
                    .map(|_| tree.clone())
                });
                match removed {
                    Ok(tree) => eprintln!("removed worktree {}", tree.display()),
                    Err(e) => {
                        eprintln!("paddock: worktree of {id} kept: {e}");
                        code = 1;
                    }
                }
            }
            Ok(code)
        }
        "review" => {
            if rest.is_empty() {
                return Err("review needs at least one worker id".into());
            }
            let mut stream = connect()?;
            let all = sessions(&mut stream)?;
            let mut code = 0;
            for id in &rest {
                println!("== worker {id} ==");
                let found = run_of(&all, id);
                match found {
                    Ok(text) => println!("{text}"),
                    Err(e) => {
                        println!("no review: {e}\n");
                        code = 1;
                    }
                }
            }
            Ok(code)
        }
        "lesson" | "lessons" => {
            let root = project_root(&std::env::current_dir().map_err(|e| e.to_string())?);
            let mut known = lessons::load(&root);
            let action = if rest.is_empty() { "list".to_string() } else { rest.remove(0) };
            match action.as_str() {
                "add" => {
                    let text = rest.join(" ");
                    if text.trim().is_empty() {
                        return Err("lesson add needs the lesson".into());
                    }
                    if lessons::add(&mut known, &text) {
                        lessons::save(&root, &known)?;
                        eprintln!(
                            "lesson {} saved in {}",
                            known.len(),
                            lessons::file(&root).display()
                        );
                    } else {
                        eprintln!("already known; nothing added");
                    }
                    Ok(0)
                }
                "list" => {
                    for (i, lesson) in known.iter().enumerate() {
                        println!("{}. {lesson}", i + 1);
                    }
                    if known.is_empty() {
                        eprintln!("no lessons yet in {}", lessons::file(&root).display());
                    } else if known.len() > lessons::PASSED_ON {
                        eprintln!(
                            "new workers get the last {}; merge or remove old ones to keep the list short",
                            lessons::PASSED_ON
                        );
                    }
                    Ok(0)
                }
                "remove" => {
                    let mut numbers = Vec::new();
                    for arg in &rest {
                        match arg.parse::<usize>() {
                            Ok(n) if (1..=known.len()).contains(&n) => numbers.push(n),
                            _ => return Err(format!("no lesson numbered {arg}; see `paddock lesson list`")),
                        }
                    }
                    if numbers.is_empty() {
                        return Err("lesson remove needs a number from `paddock lesson list`".into());
                    }
                    let mut n = 0;
                    known.retain(|_| {
                        n += 1;
                        !numbers.contains(&n)
                    });
                    lessons::save(&root, &known)?;
                    eprintln!("{} left", known.len());
                    Ok(0)
                }
                other => Err(format!("unknown lesson command `{other}`: use add, list or remove")),
            }
        }
        "help" | "--help" | "-h" => {
            println!("{USAGE}");
            Ok(0)
        }
        other => Err(format!("unknown command `{other}`; try `paddock help`")),
    }
}
