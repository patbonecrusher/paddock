# Lessons: how a coordinator learns from its workers

A coordinator session hands tasks to workers. Workers make mistakes that the
coordinator could have prevented: they run the wrong test command, push when
they should not, or stall on something the handoff never mentioned. Lessons
are how that knowledge is kept, so the next worker starts with it.

Nothing is retrained. A lesson is an instruction in a text file, passed to new
workers. Remove the line and it stops applying.

## The loop

```
  coordinator ── spawn ──▶ worker ── report + "Friction" ──▶ coordinator
       ▲                                                          │
       │                                                   paddock review
       │                                                          │
  lessons given to                                         paddock lesson add
  every new worker ◀──────── .paddock/lessons.md ◀────────────────┘
```

1. **A worker runs.** `paddock spawn` adds two things to its task: the
   project's recent lessons, and a request to end its final report with a
   section headed "Friction" (what slowed it down, went wrong, or was missing
   or mistaken in its instructions).
2. **The coordinator looks at the evidence.** When the worker finishes,
   `paddock wait` prints, under the report, what happened in the run (`paddock
   review ID` prints it again), including the detours
   a final report tends to leave out.
3. **The coordinator records lessons.** Anything that would have prevented the
   trouble, and will apply again, goes in with `paddock lesson add`.
4. **The next worker starts with them.** The coordinator reads the list before
   writing a handoff, and `paddock spawn` passes it on regardless.
5. **You can change the list at any time**, in the app or in the file.

## An example

Monday, the coordinator starts a worker on a ticket. The worker runs
`make test` three times; it fails each time because it needs a database the
worker does not have. You type "just run make test-unit". Later it tries to
push and you decline. It finishes, and its report ends:

```
Friction
- I did not know which test command to use.
```

The coordinator runs the review:

```
$ paddock review 40f8ed05
== worker 40f8ed05 ==
1 prompt after the task (typed by the person, or sent with `paddock send`)
  - just run make test-unit
1 action declined by the person
  - Bash: git push
3 tool calls of 57 failed
  - 3× Bash: make test
41 min, 12k output tokens, context peaked at 96k tokens
```

and records what it learned:

```
$ paddock lesson add "Run make test-unit; make test needs a database workers do not have."
$ paddock lesson add "Commit on the branch; do not push."
```

Tuesday's worker is told both before it starts, and hits neither problem.

## Commands

| Command | What it does |
| --- | --- |
| `paddock review ID...` | Print what went on in each worker's run. |
| `paddock lesson list` | Number and print the project's lessons. |
| `paddock lesson add TEXT` | Add a lesson. A repeat of an existing one is not added. |
| `paddock lesson remove NUMBER...` | Remove lessons by their number in the list. |
| `paddock spawn --no-lessons ...` | Start a worker without the lessons or the Friction request. |

### What `paddock review` reports

It reads the worker's Claude Code transcript (under `~/.claude/projects`) and
counts:

- **Prompts after the task.** Someone stepped in or followed up. It cannot
  tell what you typed from what the coordinator sent with `paddock send`, so
  both are listed together.
- **Interruptions**: times the worker was stopped mid-turn.
- **Declined actions**: tool calls you refused, with the command.
- **Failed tool calls**, grouped, so a command that failed five times shows as
  `5×`.
- **Subagents** the worker started.
- **Time** from its first message to its last, **output tokens**, and the
  **largest context** any request carried.

The worker's own subagents are not included in the counts. The review needs
Claude Code still to be running in the worker's session, so run it before
`paddock close`.

## The file

Lessons live in `.paddock/lessons.md` at the top of the repository:

```markdown
# Lessons for workers

<!-- Kept by Paddock (`paddock lesson`). One lesson per line, newest last.
     Each new worker in this project is given the most recent ones. Edit freely. -->

- Run make test-unit; make test needs a database workers do not have.
- Commit on the branch; do not push.
```

- **One lesson per line**, each starting with `- `. Other lines are ignored
  when reading, and are not kept when Paddock next rewrites the file.
- **A worktree shares its repository's list.** Lessons are read from and
  written to the main checkout, wherever the command runs.
- **Outside a git repository**, the file is `.paddock/lessons.md` in the
  current folder.
- **It is yours to commit.** Paddock never commits it. Committed, it follows
  the repository to other machines and teammates; left out of git (or listed
  in `.gitignore`), it stays local.

## What a new worker is told

After its task, a worker gets:

```
Lessons from earlier workers on this project. Follow them unless your task says otherwise:
- Run make test-unit; make test needs a database workers do not have.
- Commit on the branch; do not push.

End your final report with a section headed "Friction": what slowed you down, went wrong,
or was missing or mistaken in your instructions, in a few short lines. Write "none" if nothing did.
```

Only the **15 most recent** lessons are passed on. The file can hold more, but
older ones stop reaching workers, which is the signal to merge or remove them.

## Editing lessons in the app

Hover a project's header in the sidebar and click **≡**. The dialog lists the
project's lessons; change the text, remove one with ×, add one, then Save.
"Other" (sessions outside any repository) has no lessons.

## The coordinator's part

The `paddock-workers` skill tells a coordinator to:

1. Run `paddock lesson list` before writing a task or handoff.
2. Read the Friction section and the run summary under it when a worker finishes.
3. Add a lesson only when it would have prevented a problem and will apply
   again in this project: not one-off facts about a ticket, and nothing when
   the run went fine.
4. Keep the list short: replace an old lesson when a new one sharpens it.
5. Tell you which lessons it added or removed.

If the same lesson keeps coming back, the repository is what needs fixing: its
`CLAUDE.md`, a script, or the test setup. A lesson is a patch for the next
worker; a fix in the repository helps everyone.

## Limits

- Lessons guide the instructions workers receive. They do not change the
  model, and a worker can still ignore one.
- The coordinator decides what is worth recording, so a lesson can be wrong.
  Review the file as you would any other change before committing it.
- Lessons are per repository. There is no list shared across projects.

## Where the code is

- `crates/daemon/src/cli/lessons.rs`: the file format and the text given to workers.
- `crates/daemon/src/cli/review.rs`: reading a transcript into a review.
- `crates/daemon/src/bin/paddock.rs`: the `review`, `lesson` and `spawn` commands.
- `skills/paddock-workers/SKILL.md`: the coordinator's instructions.
- `app/src/main.ts` (`editLessons`) and `app/src-tauri/src/main.rs`
  (`lessons_read`, `lessons_write`): the dialog in the app.
