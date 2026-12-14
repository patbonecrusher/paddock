---
name: paddock-workers
description: Start worker sessions the user can watch and talk to directly, instead of in-process subagents. Use only when the environment variable PADDOCK_SESSION is set (you are running inside the Paddock terminal app) and the user asks for workers, parallel sessions, or delegated work they want to interact with.
---

# Workers in Paddock

You are running inside Paddock, a terminal app that shows each Claude Code
session in a sidebar. The `paddock` command starts **workers**: separate Claude
Code sessions, each in its own terminal, listed under yours. Unlike a
subagent, the user can open a worker, type to it, and answer its questions.

Check first: `echo $PADDOCK_SESSION`. If it is empty, this skill does not
apply; use ordinary subagents.

If `paddock` is not found, use `"$PADDOCK_CLI"` in its place.

## When to use a worker rather than a subagent

- The user asked for workers or wants to steer the work themselves.
- The task is long, and the user may want to look in or redirect it.
- The task may need the user's decisions or permission along the way.

For a quick lookup whose result only you need, a subagent is still lighter.

## Commands

```sh
# Start a worker. Prints its id on stdout. It starts working at once.
id=$(paddock spawn --name "short label" "The full task, self-contained.")

# Optional: another directory, or arguments for claude after --
paddock spawn --name docs --cwd /path/to/repo "Task..." -- --model sonnet

# Optional: sandboxed. Its shell can write only in its folder (plus any
# --allow-write DIR), and it works there without asking for permission.
paddock spawn --sandbox --allow-write ~/.cargo --worktree PROJ-123-slug "Task..."

# Wait for workers to finish their turn and print each one's final message.
# Exits 2 on timeout (default 540 seconds); just run it again.
paddock wait "$id"            # or several ids: paddock wait $a $b $c

# Look without waiting.
paddock status "$id"
paddock list

# Send a follow-up prompt to a worker, then wait again for the new answer.
paddock send "$id" "Also cover the error paths."

# Remove a worker when it is no longer needed.
paddock close "$id"
paddock close --remove-worktree "$id"   # and its worktree, if it has no uncommitted work
```

## Working on a ticket: one worktree per ticket

When the user asks you to start work on a Jira, GitHub or GitLab ticket, give
it its own worktree and worker:

1. Fetch the ticket and read enough of the code to know what the work involves.
2. Write the handoff: everything the worker needs, since it sees none of this
   conversation. Include the ticket id and link, the goal, acceptance
   criteria, the files and areas involved, constraints, how to test, and what
   to report back. Unless the user says otherwise, tell it to commit on its
   branch and not to push or open a pull or merge request.
3. Start it, from inside the repository:

   ```sh
   id=$(paddock spawn --worktree PROJ-123-short-slug --handoff - <<'HANDOFF'
   # PROJ-123: title
   ...
   HANDOFF
   )
   ```

   This creates the sibling folder `<repo>-<branch>` on a new branch from the
   current commit (`--base origin/main` to start elsewhere), writes the text
   there as `handoff.md`, and starts a worker told to read it. Follow the
   user's or the repository's branch naming if there is one. An existing
   branch or worktree of that name is reused.
4. Tell the user the worker's name, then `paddock wait "$id"` and relay its report.
5. Only when the user says the work is finished with (merged or abandoned):
   `paddock close --remove-worktree "$id"`. It refuses if the worktree has
   uncommitted work, and never deletes the branch.

## How to work with them

- Write each task so it stands alone: the worker knows nothing of this
  conversation. Say what to do, where, and what to report back.
- A worker's final message is all you get back, so ask for the facts you need
  in that report.
- Start independent workers together, then wait for all of them in one
  `paddock wait`. Run a long wait in the background if you have other work.
- A worker in state `blocked` is waiting on the user (a permission request or
  a question). The app notifies them; keep waiting, and mention it if it lasts.
- Workers start in the default permission mode, so the user approves their
  actions. Do not pass flags that bypass permissions unless the user asks.
- Use `--sandbox` when the user asks for sandboxed or unattended workers. A
  sandboxed worker cannot push over SSH; push its branch yourself. If its
  build fails with "Operation not permitted" on a cache folder, tell the
  user which folder needs `--allow-write`.
- Workers edit the same files you do. Give them separate areas, or separate
  worktrees, when they change code in parallel.
- Close workers when their results are in, unless the user wants to keep them.
