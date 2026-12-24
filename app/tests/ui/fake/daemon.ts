//! A stand-in for everything behind the Tauri bridge: the app process and the
//! daemon it talks to. It is loaded into the page ahead of the app's own
//! script (see `../vite.config.ts`), answers the commands the app invokes and
//! sends the events it listens for, and keeps a record for the tests.
//!
//! It behaves like the real thing where the frontend can tell the difference:
//! the order of the messages after a session is created, an extra terminal
//! taking over when its session's first terminal is closed, `set_settings`
//! and the install commands announcing themselves to every window.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { THEMES } from "../../../src/themes";
import type { Call, FakeDaemon, Seed, SessionInfo, Setup, UiEvent } from "./types";

const seed: Seed = window.__PADDOCK_SEED__ ?? {};
const home = seed.home ?? "/home/user";

const STATE_KEY = "__fake_daemon";
const COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"];

interface State {
  sessions: SessionInfo[];
  settings: Record<string, unknown> | null;
  setup: Setup;
  /** Numbers the sessions made here: t1, t2, ... */
  next: number;
}

// Kept for the life of the tab, so a test can reload the page and find the
// daemon as it left it, the way the real one outlives the window.
const kept = sessionStorage.getItem(STATE_KEY);
const state: State = kept
  ? (JSON.parse(kept) as State)
  : {
      sessions: seed.sessions ?? [],
      settings: seed.settings ?? null,
      setup: {
        app: "0.1.15",
        daemon: "0.1.15",
        daemon_stale: false,
        skill: "current",
        skill_path: `${home}/.claude/skills/paddock-workers/SKILL.md`,
        hook: "current",
        ...seed.setup,
      },
      next: 1,
    };

const changes: Record<string, unknown> = structuredClone(seed.changes ?? {});
const lessons: Record<string, string[]> = structuredClone(seed.lessons ?? {});

function keep() {
  sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
}

type Internals = {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  runCallback: (id: number, data: unknown) => void;
};
const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;

/** The sending end of a `Channel` the page passed to a command. Messages are
 *  numbered as Tauri numbers them, and arrive later, never during the call. */
class Pipe {
  private index = 0;
  constructor(private id: number) {}
  send(message: unknown) {
    const index = this.index++;
    setTimeout(() => internals().runCallback(this.id, { message, index }), 0);
  }
}

const isChannel = (value: unknown): value is { id: number } =>
  typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "number" && "onmessage" in value;

let watcher: Pipe | null = null;
let feed: Pipe | null = null;
const attached = new Map<string, { data: Pipe; events: Pipe }>();
const failing = new Map<string, string>();
const held = new Map<string, (() => void)[]>();

function broadcast() {
  keep();
  watcher?.send({ type: "sessions", sessions: structuredClone(state.sessions) } satisfies UiEvent);
}

function emit(event: string, payload: unknown = null) {
  void internals().invoke("plugin:event|emit", { event, payload });
}

const bytes = (text: string) => new TextEncoder().encode(text).buffer;

/** Forgets a session. Its first extra terminal, if any, becomes the session,
 *  and the other terminals and the workers follow it. */
function remove(id: string) {
  if (!state.sessions.some((s) => s.id === id)) return;
  state.sessions = state.sessions.filter((s) => s.id !== id);
  const heir = state.sessions.find((s) => s.pane_of === id);
  if (heir) heir.pane_of = null;
  for (const s of state.sessions) {
    if (s.pane_of === id) s.pane_of = heir?.id ?? null;
    if (s.parent === id && heir) s.parent = heir.id;
  }
  // Its connection is the app's to drop, with `detach`, once the page has
  // heard: until then a resize or a key for it is still taken.
}

const commands: Record<string, (args: Record<string, unknown>) => unknown> = {
  watch(args) {
    watcher = new Pipe((args.onEvent as { id: number }).id);
    broadcast();
  },
  create_session(args) {
    const cwd = (args.cwd as string | null) ?? home;
    // An extra terminal of an extra terminal joins the same session.
    const asked = state.sessions.find((s) => s.id === args.paneOf);
    const host = asked ? (asked.pane_of ?? asked.id) : null;
    const like = state.sessions.find((s) => s.cwd === cwd);
    const id = `t${state.next++}`;
    state.sessions.push({
      id,
      parent: null,
      name: null,
      branch: like?.branch ?? null,
      pane_of: host,
      cwd,
      project: like?.project ?? null,
      running: false,
      pid: null,
      command: null,
      asking: null,
      claude: null,
    });
    // The list first, then the answer to the one who asked.
    broadcast();
    watcher?.send({ type: "created", session: id } satisfies UiEvent);
  },
  close_session(args) {
    remove(args.session as string);
    broadcast();
  },
  // As the daemon does it: a field left out is left alone, an empty one is
  // cleared, and a refusal is an event, not the command failing.
  describe_session(args) {
    const session = state.sessions.find((s) => s.id === args.session);
    const refuse = (message: string) => watcher?.send({ type: "error", message } satisfies UiEvent);
    if (!session) return refuse(`no session ${String(args.session)}`);
    const color = args.color as string | null;
    if (color && !COLORS.includes(color)) return refuse(`no colour "${color}"`);
    const name = args.name as string | null;
    if (name !== null) session.name = name.trim().slice(0, 60).trim() || null;
    if (color !== null) session.color = color || null;
    broadcast();
  },
  attach(args) {
    const id = args.session as string;
    const events = new Pipe((args.onEvent as { id: number }).id);
    const session = state.sessions.find((s) => s.id === id);
    if (!session) {
      events.send({ type: "error", message: `no session ${id}` } satisfies UiEvent);
      return;
    }
    const data = new Pipe((args.onData as { id: number }).id);
    attached.set(id, { data, events });
    const started = !session.running;
    if (started) {
      session.running = true;
      session.pid = 4000 + state.sessions.indexOf(session);
    }
    events.send({ type: "attached", session: id, pid: session.pid, started } satisfies UiEvent);
    // The scrollback, replayed in one piece.
    data.send(bytes(seed.scrollback?.[id] ?? "$ "));
    if (started) broadcast();
  },
  detach(args) {
    attached.delete(args.session as string);
  },
  pty_write(args) {
    if (!attached.has(args.session as string)) throw "not attached";
  },
  pty_resize(args) {
    if (!attached.has(args.session as string)) throw "not attached";
  },
  follow(args) {
    feed = new Pipe((args.onEvent as { id: number }).id);
    feed.send({ type: "feed", reset: true, entries: seed.feeds?.[args.agent as string] ?? [] } satisfies UiEvent);
  },
  unfollow() {
    feed = null;
  },
  send_input() {},
  get_settings: () => state.settings,
  set_settings(args) {
    state.settings = args.settings as Record<string, unknown>;
    keep();
    emit("settings", structuredClone(state.settings));
  },
  setup_status: () => structuredClone(state.setup),
  install_skill() {
    state.setup.skill = "current";
    keep();
    emit("setup");
  },
  install_hook() {
    state.setup.hook = "current";
    keep();
    emit("setup");
  },
  restart_daemon() {
    state.setup.daemon = state.setup.app;
    state.setup.daemon_stale = false;
    keep();
    emit("setup");
  },
  show_settings() {},
  open_url() {},
  changes_read(args) {
    const known = changes[args.dir as string];
    if (!known) throw "not in a git repository";
    return structuredClone(known);
  },
  changes_diff(args) {
    const text = seed.diffs?.[args.path as string];
    if (text === undefined) throw `no diff for ${String(args.path)}`;
    return text;
  },
  // As git does it: the branch's commits are then the target's too, and nothing differs any more.
  changes_merge(args) {
    const known = changes[args.dir as string] as { commits: unknown[]; more_commits: number; files: unknown[] };
    known.commits = [];
    known.more_commits = 0;
    known.files = [];
    return "Fast-forward";
  },
  worktree_remove(args) {
    delete changes[args.dir as string];
  },
  lessons_read: (args) => structuredClone(lessons[args.project as string] ?? []),
  lessons_write(args) {
    lessons[args.project as string] = args.lessons as string[];
  },
  // What the Tauri API itself asks for on the app's behalf.
  "plugin:path|resolve_directory": () => home,
  "plugin:window|set_badge_count": () => null,
  "plugin:window|set_theme": () => null,
  "plugin:window|close": () => null,
};

const calls: Call[] = [];
const unknown: string[] = [];

mockWindows(location.pathname.includes("settings") ? "settings" : "main");
mockIPC(
  async (cmd, payload) => {
    const args = (payload ?? {}) as Record<string, unknown>;
    // Channels are told apart from data, which is copied as it stood.
    const plain = Object.fromEntries(
      Object.entries(args).map(([key, value]) => [key, isChannel(value) ? "<channel>" : structuredClone(value)]),
    );
    calls.push({ cmd, args: plain });
    const handler = commands[cmd];
    if (!handler) {
      unknown.push(cmd);
      throw `the fake daemon has no command ${cmd}`;
    }
    const waiting = held.get(cmd);
    if (waiting) await new Promise<void>((resolve) => waiting.push(resolve));
    const failure = failing.get(cmd);
    if (failure !== undefined) throw failure;
    return handler(args);
  },
  { shouldMockEvents: true },
);

const notifications: { title: string; body: string }[] = [];
// The notification plug-in goes through this, as it does in the app.
class FakeNotification {
  static permission = "granted";
  static requestPermission = async () => "granted";
  constructor(title: string, options?: { body?: string }) {
    notifications.push({ title, body: options?.body ?? "" });
  }
}
(window as unknown as { Notification: unknown }).Notification = FakeNotification;

if (seed.pane) window.__pane = seed.pane;

const daemon: FakeDaemon = {
  calls,
  unknown,
  notifications,
  themes: THEMES.map((t) => ({ id: t.id, name: t.name, dark: t.dark, bg: t.ui.bg })),
  sessions: () => structuredClone(state.sessions),
  setSessions(list) {
    state.sessions = list;
    broadcast();
  },
  update(id, patch) {
    const session = state.sessions.find((s) => s.id === id);
    if (!session) throw new Error(`no session ${id}`);
    Object.assign(session, patch);
    broadcast();
  },
  add(session) {
    state.sessions.push(session);
    broadcast();
  },
  send: (event) => watcher?.send(event),
  sendTo: (session, event) => attached.get(session)?.events.send(event),
  sendFeed: (event) => feed?.send(event),
  emit,
  output(session, text) {
    const pipes = attached.get(session);
    if (!pipes) throw new Error(`${session} is not attached`);
    pipes.data.send(bytes(text));
  },
  setSettings(settings) {
    state.settings = settings;
    keep();
  },
  setSetup(patch) {
    Object.assign(state.setup, patch);
    keep();
  },
  fail(cmd, message) {
    if (message === null) failing.delete(cmd);
    else failing.set(cmd, message);
  },
  hold(cmd) {
    if (!held.has(cmd)) held.set(cmd, []);
  },
  release(cmd) {
    const waiting = held.get(cmd) ?? [];
    held.delete(cmd);
    for (const resume of waiting) resume();
  },
};
window.__daemon = daemon;
