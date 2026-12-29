# Paddock

A terminal app for agentic work with [Claude Code](https://claude.com/claude-code). It keeps your sessions alive
across restarts and shows every subagent and worker each one has spawned, so you can run a coordinator and still see,
and talk to, everything working for it.

**[Project page](https://patbonecrusher.github.io/paddock/)**

![Paddock window](docs/screenshot.png)

```sh
brew install --cask patbonecrusher/tap/paddock
```

macOS 13 or later, Apple silicon.

**Linux** (x86-64): `.deb` and `.rpm` packages are attached to each
[release](https://github.com/patbonecrusher/paddock/releases/latest). The Linux build is new: the daemon's tests pass
there, but the app has had little use, so expect rough edges and please report them. Shortcuts use Ctrl+Shift in
place of ⌘, Ctrl+Shift+Alt+D splits down, and Ctrl+Alt+Shift with an arrow moves a terminal.

## What it does

- **Real terminals.** Each session is a full terminal (xterm.js) on its own PTY. Split any terminal to the right or
  down as often as you like and drag the dividers. Drag a terminal by the grip (⠿) among its hover buttons onto
  another one to move it to that side of it, or onto its middle to swap the two. A split that runs Claude Code
  gets its own line under the session in the sidebar, with its subagents listed beneath it.
- **Changes at a glance.** Hover a session in a git repository and click ± to see what it changed, file by file,
  with each file's diff. A worker in its own worktree is compared with the checkout it came from, and its branch
  can be merged there with one click (only commits are merged, and a merge that conflicts is taken back), then
  removed with its worktree. Discarding unmerged work takes a second click that says what will be deleted.
- **Sessions that survive.** A background daemon owns the terminals, so closing the window loses nothing. After a
  reboot each session comes back in its directory with its scrollback, and a session that was running Claude Code
  resumes that conversation.
- **Every subagent in view.** The sidebar lists the subagents of each Claude Code session with what each is doing,
  its tool-call count, model and context use. Click one to read its transcript live. Six or more of several agent
  types are listed under a foldable heading per type (Settings > Sidebar turns this off).
- **Workers you can talk to.** A coordinating Claude can start workers with the bundled `paddock` command: separate
  Claude Code sessions, each in its own terminal, nested under the coordinator. Open one and type to it directly.
  `paddock spawn --worktree BRANCH --handoff FILE` gives a worker its own git worktree and a `handoff.md` to start from.
- **Know who is waiting.** Rows turn blue when a session is asking you something and green when it has finished
  while you were elsewhere. A notification and a dock badge tell you when the window is in the background, and ⌘J
  jumps to the next session that is waiting.
- **Links.** ⌘-click a web address in a terminal to open it in your browser, including links that programs mark
  themselves (OSC 8).
- **Names and colours.** Double-click a session's title in the sidebar to name it, and right-click the row to give
  it one of eight colours, shown as a stripe down its side. Each terminal of a split has its own: a label in its top
  right corner, which shows up under the pointer on a terminal that has neither yet. Double-click or right-click it
  the same way. An empty name brings back the usual one. A name given here holds until the next `/rename` in that
  session's Claude Code.
- **Themes.** Settings (⌘,) has a gallery of over 80 colour themes, each with a small preview; picking one recolours
  the whole window at once.

## Keys

| Key | Action |
| --- | --- |
| ⌘T | New session |
| ⌘1 … ⌘9 | Switch session |
| ⌘D / ⇧⌘D | Split right / down |
| ⇧⌘↩ | Zoom the focused terminal to fill the session, or put it back |
| ⌥⌘← / ⌥⌘→ / ⌥⌘↑ / ⌥⌘↓ | Swap the focused terminal with its neighbour on that side |
| ⌘J | Next session waiting on you |
| ⌘+ / ⌘− / ⌘0 | Terminal text larger / smaller / default |

The text of everything else (sidebar, status bar, dialogs) has its own size in Settings > Interface.

## Setting up Claude Code

Two optional pieces make Paddock more useful. Both ship inside the app, and Settings > Setup installs either with
one click (for the hook it adds the four entries below to `~/.claude/settings.json`, keeping a copy of the file as
`settings.json.paddock-backup`). The steps by hand:

**The hook** tells Paddock when Claude Code is blocked on a permission request or a question. Without it,
sessions still show busy and idle, but not "asking". Copy it somewhere on your disk:

```sh
mkdir -p ~/.local/bin
cp /Applications/Paddock.app/Contents/Resources/hooks/paddock-hook ~/.local/bin/
```

(On Linux the two files are under `/usr/lib/Paddock/`.)

and add it to `~/.claude/settings.json` for these four events:

```json
{
  "hooks": {
    "Notification":     [{ "hooks": [{ "type": "command", "command": "\"$HOME/.local/bin/paddock-hook\"", "async": true, "timeout": 5 }] }],
    "PostToolUse":      [{ "hooks": [{ "type": "command", "command": "\"$HOME/.local/bin/paddock-hook\"", "async": true, "timeout": 5 }] }],
    "Stop":             [{ "hooks": [{ "type": "command", "command": "\"$HOME/.local/bin/paddock-hook\"", "async": true, "timeout": 5 }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.local/bin/paddock-hook\"", "async": true, "timeout": 5 }] }]
  }
}
```

The hook does nothing outside Paddock: it exits at once unless the session was started by the app.

**The skill** teaches a coordinating Claude to use `paddock`. Install or update it from Settings > Setup, or by hand:

```sh
mkdir -p ~/.claude/skills/paddock-workers
cp /Applications/Paddock.app/Contents/Resources/skills/paddock-workers/SKILL.md ~/.claude/skills/paddock-workers/
```

Then, in a session inside a repository, ask Claude to "use workers" or to "start a worker on ticket PROJ-123".

A note in the status bar says when the skill or the hook is missing or differs from the one in the app, and when the background
service is older than the app needs.

**Updates keep your terminals.** When a newer app starts and finds an older background service, the service replaces
itself with the new version in place: shells, Claude Code and everything else in the terminals keep running, and the
windows reconnect. This works from a service of 0.1.17 on; an older one keeps running its own version until it is
restarted once. Settings > Setup has a Restart button for that. Restarting ends the programs running in the terminals;
the sessions come back in their folders with their scrollback, and Claude Code conversations resume.

## The `paddock` command

`paddock` is on the `PATH` of every Paddock session.

```
paddock spawn [--name NAME] [--cwd DIR] TASK [-- CLAUDE_ARGS...]
paddock spawn --worktree BRANCH [--base REF] [--handoff FILE] [TASK]
paddock spawn --sandbox [--allow-write DIR]... (with either form above)
paddock wait ID... [--timeout SECONDS]     wait for workers, print their final messages and run summaries
paddock status ID...
paddock send ID MESSAGE                    type a follow-up into a worker
paddock list [--all]
paddock close [--remove-worktree] ID...
```

### Sandboxed workers

`--sandbox` starts the worker with Claude Code's own sandbox turned on, so it can work without asking at every step:

- Shell commands can write only inside the worker's folder, the system temp folder, and any `--allow-write DIR`. In a worktree, the repository's git data is writable too, so the worker can commit.
- Shell commands and file edits inside the folder run without a prompt. Edits outside it, and network hosts not already allowed, still ask you.
- The worker cannot retry a command outside the sandbox.
- SSH and cloud credentials are hidden from its shell, so it cannot `git push` over SSH. Push from the coordinator.

Build tools that keep a cache in your home folder need it allowed, for example `--allow-write ~/.cargo`. This is Claude Code's sandbox, not a container: it limits accidents, and Claude Code's documentation says it is not a security boundary.

### Lessons from workers

A coordinator can learn from what its workers got wrong, so the next worker starts better informed.

- **Evidence.** `paddock review ID` reads a worker's transcript and prints what its final message leaves out:
  prompts it needed after its task, actions you declined, commands that kept failing, time and tokens. Every
  worker is also asked to end its report with a "Friction" section.
- **Lessons.** The coordinator records what would have prevented the trouble with `paddock lesson add "…"`.
  Lessons are one line each in `.paddock/lessons.md` at the top of the repository: a plain file you can read,
  edit and commit, so it follows the repository to other machines.
- **Passed on.** `paddock spawn` gives the 15 most recent lessons to each new worker (`--no-lessons` skips
  this), and the `paddock-workers` skill has the coordinator read them before writing a handoff.
- **Yours to edit.** Hover a project's header in the sidebar and click ≡ to change or remove its lessons.

Nothing is retrained: lessons are instructions, and a wrong one stops applying as soon as you remove it.

The full description is in [docs/lessons.md](docs/lessons.md).

## How it works

```
Paddock.app ──┐
paddock ────────────┼── unix socket ── paddock-daemon ── PTYs ── your shells and Claude Code
```

The daemon is started by the app on first launch and keeps running when the window closes. It stores its state in
`~/.paddock/` (sessions, scrollback, hook events, log). Set `PADDOCK_HOME` to use another directory.

A daemon is replaced by a newer one without closing a terminal. Asked to (`Upgrade` in the protocol), it stops reading
terminal output, writes which open file descriptor is which to `handoff.json`, asks the new binary whether it can read
that (`--check-handoff`), and then `exec`s it in the same process (`--adopt`). The terminals' descriptors, the
listening socket and the lock stay open across the `exec`, and the shells stay children of the same process, so their
exit codes are still seen. Output produced meanwhile waits in the terminals. If the new binary refuses or cannot be
run, the old daemon carries on unchanged.

To learn about Claude Code sessions and subagents the daemon reads files Claude Code writes under `~/.claude`
(`sessions/`, and the transcripts in `projects/`). These are not a documented interface, so a Claude Code update
can change them; the daemon reads them defensively and shows less rather than failing.

Everything stays on your machine. Paddock makes no network requests of its own.

## Building from source

Needs Rust, Node 22 and the Xcode command-line tools.

```sh
cd app && npm install
npm run tauri dev          # run from source
cd .. && cargo test        # protocol and daemon tests
./build.sh                 # build/Paddock.app, ad-hoc signed
```

Layout: `crates/proto` (wire protocol), `crates/daemon` (the daemon and `paddock`), `app` (the Tauri app and its
TypeScript interface), `hooks` and `skills` (the Claude Code pieces above).

### Testing

`cargo test` covers the protocol and the daemon. The interface has its own tests, in `app/tests/ui`:

```sh
cd app
npx playwright install chromium   # once
npm run test:ui                   # all of them, headless, in under a minute
npx playwright test splits        # one file; add -g "words of a test's name" for one test
```

They load the real pages (`index.html` and `settings.html`, built by Vite) in headless Chromium and click and type
in them. In place of Tauri there is a fake of the app process and the daemon, `app/tests/ui/fake/daemon.ts`, built on
`@tauri-apps/api/mocks`: it answers the commands the pages invoke, sends the events they listen for, and records
every call. No daemon is started and nothing under `~/.paddock` or `~/.claude` is read or written. A command the
fake does not know fails the test that met it, so a new command needs an answer there.

A test marked `test.fail` describes a known bug: it passes while the bug is there and fails once it is fixed, which
is the moment to remove the mark. A failed test leaves a trace in `app/tests/ui/results`; `npx playwright show-trace`
on it shows the page at every step.

## License

MIT. See [LICENSE](LICENSE).

Most colour themes come from [iTerm2-Color-Schemes](https://github.com/mbadolato/iTerm2-Color-Schemes) (MIT);
`Tools/import-themes.py` brings in more.
