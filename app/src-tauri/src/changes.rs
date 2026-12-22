//! What a session has changed in its git checkout, for looking over before
//! it is merged: files, commits and diffs. For a worker in its own worktree
//! the comparison is with the checkout it was made from, and its branch can
//! be merged there or thrown away.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Paddock's own note to a worker: not part of its work.
const NOTE: &str = "handoff.md";
/// A diff longer than this is cut: it is for reading, not for applying.
const DIFF_LIMIT: usize = 400 * 1024;
const COMMITS_SHOWN: usize = 50;

#[derive(Serialize, Debug, PartialEq)]
pub struct Changes {
    /// Top folder of the checkout the session is in.
    pub root: String,
    pub branch: Option<String>,
    /// Set for a linked worktree: where its work would be merged.
    pub target: Option<Target>,
    /// Commits on the branch that the target does not have, newest first.
    pub commits: Vec<Commit>,
    /// More commits than are listed.
    pub more_commits: usize,
    pub files: Vec<FileChange>,
    /// Files with changes that are not committed, untracked ones included.
    pub uncommitted: usize,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Target {
    pub root: String,
    /// Its branch, or a short commit id when it is on none.
    pub name: String,
    /// Commits there that the worktree's branch does not have.
    pub ahead: usize,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Commit {
    pub id: String,
    pub subject: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct FileChange {
    pub path: String,
    /// `added`, `modified`, `deleted` or `untracked`.
    pub status: &'static str,
    /// Lines added and removed; none for a binary file.
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

fn run(dir: &Path, args: &[&str]) -> Result<(bool, String, String), String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        // Paths as they are, not quoted and escaped.
        .args(["-c", "core.quotePath=false"])
        .args(args)
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    Ok((
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).trim().to_string(),
    ))
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    match run(dir, args)? {
        (true, out, _) => Ok(out),
        (false, out, err) => Err(if err.is_empty() { out.trim().to_string() } else { err }),
    }
}

fn line(dir: &Path, args: &[&str]) -> Result<String, String> {
    git(dir, args).map(|out| out.trim().to_string())
}

struct Place {
    root: PathBuf,
    /// The checkout this worktree was made from, when it is a linked one.
    main: Option<PathBuf>,
    /// The commit changes are measured from.
    base: String,
}

fn same(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

fn place(dir: &Path) -> Result<Place, String> {
    let root = PathBuf::from(
        line(dir, &["rev-parse", "--show-toplevel"]).map_err(|_| "not in a git repository".to_string())?,
    );
    let listed = git(&root, &["worktree", "list", "--porcelain"])?;
    let main = listed
        .lines()
        .find_map(|l| l.strip_prefix("worktree "))
        .map(PathBuf::from)
        .filter(|main| !same(main, &root));
    let base = match &main {
        Some(main) => {
            let theirs = line(main, &["rev-parse", "HEAD"])?;
            line(&root, &["merge-base", "HEAD", &theirs])?
        }
        // A repository without a commit yet has nothing to compare with.
        None => line(&root, &["rev-parse", "HEAD"]).map_err(|_| "no commits yet".to_string())?,
    };
    Ok(Place { root, main, base })
}

fn untracked(root: &Path) -> Result<Vec<String>, String> {
    Ok(git(root, &["ls-files", "--others", "--exclude-standard", "-z"])?
        .split('\0')
        .filter(|path| !path.is_empty() && *path != NOTE)
        .map(str::to_string)
        .collect())
}

pub fn changes(dir: &Path) -> Result<Changes, String> {
    let at = place(dir)?;
    let root = &at.root;
    let branch = line(root, &["branch", "--show-current"]).ok().filter(|b| !b.is_empty());

    let mut files: Vec<FileChange> = Vec::new();
    // Working tree against the base: commits, staged and unstaged changes alike.
    let status = git(root, &["diff", "--no-renames", "--name-status", "-z", &at.base])?;
    let mut parts = status.split('\0');
    while let (Some(kind), Some(path)) = (parts.next(), parts.next()) {
        let status = match kind.chars().next() {
            Some('A') => "added",
            Some('D') => "deleted",
            _ => "modified",
        };
        files.push(FileChange { path: path.to_string(), status, added: None, removed: None });
    }
    let counts = git(root, &["diff", "--no-renames", "--numstat", "-z", &at.base])?;
    for entry in counts.split('\0') {
        let mut fields = entry.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (fields.next(), fields.next(), fields.next()) else {
            continue;
        };
        if let Some(file) = files.iter_mut().find(|f| f.path == path) {
            // "-" for a binary file.
            file.added = added.parse().ok();
            file.removed = removed.parse().ok();
        }
    }
    for path in untracked(root)? {
        let lines = std::fs::read(root.join(&path))
            .ok()
            .filter(|bytes| !bytes.contains(&0))
            .map(|bytes| bytes.split(|&b| b == b'\n').filter(|l| !l.is_empty()).count() as u32);
        files.push(FileChange { path, status: "untracked", added: lines, removed: lines.map(|_| 0) });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));

    let uncommitted = git(root, &["status", "--porcelain", "-z", "--no-renames"])?
        .split('\0')
        .filter(|entry| entry.len() > 3 && &entry[3..] != NOTE)
        .count();

    let range = format!("{}..HEAD", at.base);
    let mut commits: Vec<Commit> = git(root, &["log", "--format=%h%x09%s", &range])?
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .map(|(id, subject)| Commit { id: id.to_string(), subject: subject.to_string() })
        .collect();
    let more_commits = commits.len().saturating_sub(COMMITS_SHOWN);
    commits.truncate(COMMITS_SHOWN);

    let target = match &at.main {
        Some(main) => {
            let name = line(main, &["branch", "--show-current"])
                .ok()
                .filter(|b| !b.is_empty())
                .map_or_else(|| line(main, &["rev-parse", "--short", "HEAD"]), Ok)?;
            let theirs = line(main, &["rev-parse", "HEAD"])?;
            let ahead = line(root, &["rev-list", "--count", &format!("{}..{theirs}", at.base)])?
                .parse()
                .unwrap_or(0);
            Some(Target { root: main.display().to_string(), name, ahead })
        }
        None => None,
    };

    Ok(Changes {
        root: root.display().to_string(),
        branch,
        target,
        commits,
        more_commits,
        files,
        uncommitted,
    })
}

/// One file's changes as a unified diff, for reading.
pub fn diff(dir: &Path, path: &str) -> Result<String, String> {
    let at = place(dir)?;
    let root = &at.root;
    // Only a file of this checkout, named as git names it.
    if path.starts_with('/') || path.split('/').any(|part| part == "..") {
        return Err(format!("{path} is not a file of this checkout"));
    }
    let text = if untracked(root)?.iter().any(|p| p == path) {
        // Exits 1 when the files differ, which they always do here.
        run(root, &["diff", "--no-index", "--", "/dev/null", path])?.1
    } else {
        git(root, &["diff", "--no-renames", &at.base, "--", path])?
    };
    if text.len() <= DIFF_LIMIT {
        return Ok(text);
    }
    let mut end = DIFF_LIMIT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    Ok(format!("{}\n… the rest of this diff is not shown ({} KB in all)\n", &text[..end], text.len() / 1024))
}

fn linked(dir: &Path) -> Result<(Place, PathBuf, String), String> {
    let at = place(dir)?;
    let main = at.main.clone().ok_or("this session is not in a worktree of its own")?;
    let branch = line(&at.root, &["branch", "--show-current"])?;
    if branch.is_empty() {
        return Err("the worktree is not on a branch".into());
    }
    Ok((at, main, branch))
}

/// Merges a worktree's branch into the checkout it was made from. Nothing is
/// left half done: a merge that conflicts is taken back.
pub fn merge(dir: &Path) -> Result<String, String> {
    let (at, main, branch) = linked(dir)?;
    let pending = changes(&at.root)?.uncommitted;
    if pending > 0 {
        return Err(format!(
            "{pending} file{} in the worktree {} not committed. Have the work committed first: only commits are merged.",
            if pending == 1 { "" } else { "s" },
            if pending == 1 { "is" } else { "are" },
        ));
    }
    match run(&main, &["merge", "--no-edit", &branch])? {
        (true, out, _) => Ok(out.lines().last().unwrap_or("Merged.").trim().to_string()),
        (false, out, err) => {
            let conflicted = run(&main, &["rev-parse", "-q", "--verify", "MERGE_HEAD"])?.0;
            if conflicted {
                let _ = run(&main, &["merge", "--abort"]);
                return Err(format!(
                    "{branch} conflicts with {}. Nothing was merged; merge it by hand, or have the worker bring its branch up to date.",
                    line(&main, &["branch", "--show-current"]).unwrap_or_default()
                ));
            }
            Err(if err.is_empty() { out.trim().to_string() } else { err })
        }
    }
}

/// Removes a worktree and its branch. Without `force`, only when nothing
/// would be lost: no uncommitted work, and the branch already merged.
pub fn remove(dir: &Path, force: bool) -> Result<(), String> {
    let (at, main, branch) = linked(dir)?;
    // Our own note would otherwise count as uncommitted work.
    let _ = std::fs::remove_file(at.root.join(NOTE));
    let tree = at.root.display().to_string();
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&tree);
    git(&main, &args)?;
    git(&main, &["branch", if force { "-D" } else { "-d" }, &branch]).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Repo {
        dir: PathBuf,
        main: PathBuf,
        tree: PathBuf,
    }

    fn sh(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// A repository on `main` with one commit, and a worktree of it on `work`.
    fn repo(name: &str) -> Repo {
        let dir = std::env::temp_dir().join(format!("paddock-changes-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let main = dir.join("repo");
        let tree = dir.join("repo-work");
        fs::create_dir_all(&main).unwrap();
        sh(&main, &["init", "-q", "-b", "main"]);
        sh(&main, &["config", "user.name", "t"]);
        sh(&main, &["config", "user.email", "t@example.com"]);
        sh(&main, &["config", "commit.gpgsign", "false"]);
        fs::write(main.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        fs::write(main.join("gone.txt"), "bye\n").unwrap();
        sh(&main, &["add", "."]);
        sh(&main, &["commit", "-q", "-m", "start"]);
        sh(&main, &["worktree", "add", "-q", "-b", "work", tree.to_str().unwrap()]);
        Repo { dir, main, tree }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn file<'a>(changes: &'a Changes, path: &str) -> &'a FileChange {
        changes.files.iter().find(|f| f.path == path).unwrap_or_else(|| panic!("no {path} in {:?}", changes.files))
    }

    #[test]
    fn a_worktree_is_compared_with_where_it_came_from() {
        let r = repo("compare");
        // Committed work, then some that is not, a new file, and Paddock's note.
        fs::write(r.tree.join("a.txt"), "one\n2\nthree\nfour\n").unwrap();
        fs::remove_file(r.tree.join("gone.txt")).unwrap();
        sh(&r.tree, &["commit", "-q", "-am", "change a, drop gone"]);
        fs::write(r.tree.join("a.txt"), "one\n2\nthree\nfour\nfive\n").unwrap();
        fs::create_dir_all(r.tree.join("sub dir")).unwrap();
        fs::write(r.tree.join("sub dir/new é.txt"), "x\ny\n").unwrap();
        fs::write(r.tree.join("handoff.md"), "the task\n").unwrap();
        // Meanwhile the main checkout moves on.
        fs::write(r.main.join("other.txt"), "elsewhere\n").unwrap();
        sh(&r.main, &["add", "."]);
        sh(&r.main, &["commit", "-q", "-m", "meanwhile"]);

        // Asked from a folder inside the worktree.
        let seen = changes(&r.tree.join("sub dir")).unwrap();
        assert!(same(Path::new(&seen.root), &r.tree));
        assert_eq!(seen.branch.as_deref(), Some("work"));
        let target = seen.target.as_ref().unwrap();
        assert!(same(Path::new(&target.root), &r.main));
        assert_eq!((target.name.as_str(), target.ahead), ("main", 1));
        assert_eq!(seen.commits.len(), 1);
        assert_eq!(seen.commits[0].subject, "change a, drop gone");
        let paths: Vec<&str> = seen.files.iter().map(|f| f.path.as_str()).collect();
        // What main did meanwhile is not the worker's change, and the note is not work.
        assert_eq!(paths, ["a.txt", "gone.txt", "sub dir/new é.txt"]);
        let a = file(&seen, "a.txt");
        assert_eq!((a.status, a.added, a.removed), ("modified", Some(3), Some(1)));
        assert_eq!(file(&seen, "gone.txt").status, "deleted");
        let new = file(&seen, "sub dir/new é.txt");
        assert_eq!((new.status, new.added), ("untracked", Some(2)));
        assert_eq!(seen.uncommitted, 2);

        let text = diff(&r.tree, "a.txt").unwrap();
        assert!(text.contains("-two\n") && text.contains("+2\n") && text.contains("+five\n"), "{text}");
        let text = diff(&r.tree, "sub dir/new é.txt").unwrap();
        assert!(text.contains("+x\n+y\n"), "{text}");
        assert!(diff(&r.tree, "../repo/a.txt").is_err());

        // The main checkout itself is compared with its last commit, and has nowhere to merge.
        fs::write(r.main.join("a.txt"), "one\n").unwrap();
        let own = changes(&r.main).unwrap();
        assert_eq!(own.target, None);
        assert!(own.commits.is_empty());
        assert_eq!(own.files.len(), 1);
        assert_eq!(own.uncommitted, 1);
        assert!(merge(&r.main).unwrap_err().contains("not in a worktree"));
        assert!(changes(&std::env::temp_dir()).is_err());
    }

    #[test]
    fn committed_work_is_merged_and_the_worktree_removed() {
        let r = repo("merge");
        fs::write(r.tree.join("a.txt"), "one\ntwo\nthree\nfour\n").unwrap();
        // Not while something is uncommitted.
        let refused = merge(&r.tree).unwrap_err();
        assert!(refused.contains("1 file in the worktree is not committed"), "{refused}");
        sh(&r.tree, &["commit", "-q", "-am", "four"]);
        fs::write(r.tree.join("handoff.md"), "the task\n").unwrap();

        merge(&r.tree).unwrap();
        assert_eq!(fs::read_to_string(r.main.join("a.txt")).unwrap(), "one\ntwo\nthree\nfour\n");
        let after = changes(&r.tree).unwrap();
        assert!(after.files.is_empty() && after.commits.is_empty());

        remove(&r.tree, false).unwrap();
        assert!(!r.tree.exists());
        assert!(git(&r.main, &["branch", "--list", "work"]).unwrap().trim().is_empty());
    }

    #[test]
    fn a_conflicting_merge_changes_nothing() {
        let r = repo("conflict");
        fs::write(r.tree.join("a.txt"), "ONE\ntwo\nthree\n").unwrap();
        sh(&r.tree, &["commit", "-q", "-am", "shout"]);
        fs::write(r.main.join("a.txt"), "uno\ntwo\nthree\n").unwrap();
        sh(&r.main, &["commit", "-q", "-am", "translate"]);

        let refused = merge(&r.tree).unwrap_err();
        assert!(refused.contains("work conflicts with main"), "{refused}");
        assert_eq!(fs::read_to_string(r.main.join("a.txt")).unwrap(), "uno\ntwo\nthree\n");
        assert!(git(&r.main, &["status", "--porcelain"]).unwrap().is_empty());
    }

    #[test]
    fn unmerged_work_is_only_thrown_away_by_force() {
        let r = repo("discard");
        fs::write(r.tree.join("a.txt"), "changed\n").unwrap();
        sh(&r.tree, &["commit", "-q", "-am", "unmerged"]);
        fs::write(r.tree.join("scratch.txt"), "wip\n").unwrap();

        assert!(remove(&r.tree, false).is_err());
        assert!(r.tree.exists());
        remove(&r.tree, true).unwrap();
        assert!(!r.tree.exists());
        assert!(git(&r.main, &["branch", "--list", "work"]).unwrap().trim().is_empty());
        assert_eq!(fs::read_to_string(r.main.join("a.txt")).unwrap(), "one\ntwo\nthree\n");
    }
}
