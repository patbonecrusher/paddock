//! What the tests and the fake daemon agree on. The shapes of sessions and
//! events are the ones `src/main.ts` reads; they are repeated here because
//! the app does not export them.

export interface AgentInfo {
  id: string;
  agent_type: string | null;
  description: string | null;
  depth: number;
  status: "running" | "done" | "stopped";
  activity: string | null;
  tools: number;
  model?: string | null;
  context_tokens?: number | null;
}

export interface ClaudeInfo {
  session_id: string;
  name: string | null;
  status: string | null;
  waiting: string | null;
  waiting_agent?: string | null;
  model?: string | null;
  context_tokens?: number | null;
  context_window?: number | null;
  effort?: string | null;
  activity: string | null;
  agents: AgentInfo[];
}

export interface SessionInfo {
  id: string;
  parent?: string | null;
  name?: string | null;
  color?: string | null;
  branch?: string | null;
  pane_of?: string | null;
  cwd: string;
  project?: string | null;
  running: boolean;
  pid: number | null;
  command: string | null;
  asking?: string | null;
  claude: ClaudeInfo | null;
}

export type FeedEntry =
  | { kind: "prompt"; text: string; time: string | null }
  | { kind: "text"; text: string; time: string | null }
  | { kind: "tool"; id: string; name: string; summary: string; input: string; time: string | null }
  | { kind: "result"; id: string; text: string; error: boolean };

export type UiEvent =
  | { type: "sessions"; sessions: SessionInfo[] }
  | { type: "created"; session: string }
  | { type: "attached"; session: string; pid: number | null; started: boolean }
  | { type: "exited"; session: string; code: number | null }
  | { type: "feed"; reset: boolean; entries: FeedEntry[] }
  | { type: "error"; message: string }
  | { type: "disconnected" }
  | { type: "outdated"; daemon: number; app: number };

/** What the `setup_status` command answers. */
export interface Setup {
  app: string;
  daemon: string | null;
  daemon_stale: boolean;
  skill: "current" | "outdated" | "missing";
  skill_path: string;
  hook: "current" | "outdated" | "missing";
}

/** How a page starts out. Everything is optional. */
export interface Seed {
  /** `navigator.platform`: the app picks ⌘ or Ctrl+Shift from it. */
  platform?: string;
  sessions?: SessionInfo[];
  /** The saved settings; null for a first run. */
  settings?: Record<string, unknown> | null;
  setup?: Partial<Setup>;
  home?: string;
  /** What each terminal shows when it is attached, by session. */
  scrollback?: Record<string, string>;
  /** Transcripts of subagents, by agent id. */
  feeds?: Record<string, FeedEntry[]>;
  /** What `changes_read` answers, by the folder asked about. A folder not listed is not a repository. */
  changes?: Record<string, unknown>;
  /** What `changes_diff` answers, by file. */
  diffs?: Record<string, string>;
  /** Lessons for workers, by repository folder. */
  lessons?: Record<string, string[]>;
  /** `localStorage` as an earlier run of the app left it. */
  storage?: Record<string, string>;
  /** The pane the Settings window is opened on, as the app process passes it. */
  pane?: string;
}

export interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

export interface ThemeInfo {
  id: string;
  name: string;
  dark: boolean;
  bg: string;
}

/** The handle the fake daemon leaves on `window` for the tests. */
export interface FakeDaemon {
  /** Every command the page invoked, in order, plug-in commands included. */
  calls: Call[];
  /** Commands the fake has no answer for: a test fails if there are any. */
  unknown: string[];
  /** Notifications the page showed. */
  notifications: { title: string; body: string }[];
  /** The themes the app defines, read from `src/themes.ts`. */
  themes: ThemeInfo[];
  sessions(): SessionInfo[];
  /** Replaces the session list and announces it, as the daemon does on any change. */
  setSessions(list: SessionInfo[]): void;
  /** Changes one session and announces the list. */
  update(id: string, patch: Partial<SessionInfo>): void;
  /** Adds a session and announces the list. */
  add(session: SessionInfo): void;
  /** Sends an event on the watch connection. */
  send(event: UiEvent): void;
  /** Sends an event on a terminal's own connection. */
  sendTo(session: string, event: UiEvent): void;
  /** Sends an event on the subagent feed's connection. */
  sendFeed(event: UiEvent): void;
  /** Emits a Tauri event to the page's `listen` handlers. */
  emit(event: string, payload?: unknown): void;
  /** Prints `text` in a session's terminal. */
  output(session: string, text: string): void;
  /** Changes the saved settings without a word, as if while the window was closed. */
  setSettings(settings: Record<string, unknown>): void;
  /** Changes what `setup_status` answers. */
  setSetup(patch: Partial<Setup>): void;
  /** Makes a command fail with `message` from now on; null makes it work again. */
  fail(cmd: string, message: string | null): void;
  /** Keeps a command from answering until `release`. */
  hold(cmd: string): void;
  release(cmd: string): void;
}

declare global {
  interface Window {
    __PADDOCK_SEED__?: Seed;
    __daemon: FakeDaemon;
    __pane?: string;
  }
}
