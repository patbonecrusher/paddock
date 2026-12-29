import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { homeDir } from "@tauri-apps/api/path";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { applyTheme, onSystemAppearance } from "./themes";
import { DEFAULTS, FONT_FAMILY_DEFAULT, loadSettings, onSettings, saveSettings, type Settings } from "./settings";

interface AgentInfo {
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

interface ClaudeInfo {
  session_id: string;
  name: string | null;
  status: string | null;
  /** The prompt Claude Code is blocked on, if any. */
  waiting: string | null;
  /** The subagent that prompt comes from, when known. */
  waiting_agent?: string | null;
  model?: string | null;
  context_tokens?: number | null;
  context_window?: number | null;
  effort?: string | null;
  activity: string | null;
  agents: AgentInfo[];
}

interface SessionInfo {
  id: string;
  /** The session that spawned this one as a worker. */
  parent?: string | null;
  name?: string | null;
  /** One of `COLORS`, when the user gave it one. */
  color?: string | null;
  branch?: string | null;
  /** Set for an extra terminal shown inside another session's view. */
  pane_of?: string | null;
  cwd: string;
  /** Top folder of the git repository the session is in. */
  project?: string | null;
  running: boolean;
  pid: number | null;
  command: string | null;
  /** A prompt on screen before Claude Code has registered, e.g. its trust question. */
  asking?: string | null;
  claude: ClaudeInfo | null;
}

type FeedEntry =
  | { kind: "prompt"; text: string; time: string | null }
  | { kind: "text"; text: string; time: string | null }
  | { kind: "tool"; id: string; name: string; summary: string; input: string; time: string | null }
  | { kind: "result"; id: string; text: string; error: boolean };

type UiEvent =
  | { type: "sessions"; sessions: SessionInfo[] }
  | { type: "created"; session: string }
  | { type: "attached"; session: string; pid: number | null; started: boolean }
  | { type: "exited"; session: string; code: number | null }
  | { type: "feed"; reset: boolean; entries: FeedEntry[] }
  | { type: "error"; message: string }
  | { type: "disconnected" }
  | { type: "outdated"; daemon: number; app: number };

/** One session's terminal. It stays alive while hidden so switching is instant. */
interface Pane {
  id: string;
  el: HTMLElement;
  term: Terminal;
  fit: FitAddon;
  /** Bumped on every attach so callbacks from an older connection are ignored. */
  gen: number;
  state: "idle" | "attaching" | "attached";
  /** True until the replayed history has been drawn. Old output can contain
   *  questions to the terminal, and the answers must not be typed into the
   *  session as if they were new. */
  replaying: boolean;
}

const RETRY_MS = 1000;
/** Finished subagents shown per session before the rest are folded away. */
const FINISHED_SHOWN = 5;
/** Fewer subagents than this are quicker to read as one list than under headings. */
const GROUP_FROM = 6;
const ACTIVE_KEY = "paddock.active";

const list = document.getElementById("sessions")!;
const terminals = document.getElementById("terminals")!;
const empty = document.getElementById("empty")!;
const dot = document.getElementById("dot")!;
const stateLabel = document.getElementById("state")!;
const detail = document.getElementById("detail")!;

const panes = new Map<string, Pane>();
let sessions: SessionInfo[] = [];
let activeId = localStorage.getItem(ACTIVE_KEY);
let connected = false;
/** Bumped on every watch so events from an older connection are ignored. */
let watchGen = 0;
let lastError = "";
/** Why something the user just asked for failed. Shown for a while, even over a working terminal. */
let complaint = "";
let complaintTimer = 0;

function complain(err: unknown) {
  complaint = String(err);
  window.clearTimeout(complaintTimer);
  complaintTimer = window.setTimeout(() => {
    complaint = "";
    renderStatus();
  }, 8000);
  renderStatus();
}
/** The link under the pointer, shown in the status bar. */
let linkHint = "";

/** Opens a link from a terminal in the browser. A plain click is left to selecting text. */
function openLink(event: MouseEvent, uri: string) {
  if (!(isMac ? event.metaKey : event.ctrlKey)) return;
  invoke("open_url", { url: uri }).catch(complain);
}

function hoverLink(uri: string) {
  linkHint = uri ? `${isMac ? "⌘-click" : "Ctrl-click"} to open ${uri}` : "";
  renderStatus();
}
/** Set when the daemon speaks another protocol version; nothing will work until it restarts. */
let outdated = "";
let home = "";

const THEME_KEY = "paddock.theme";
/** Where the text size was kept before there was a Settings window. */
const FONT_KEY = "paddock.font-size";
const UI_FONT_KEY = "paddock.ui-font-size";
/** What the Settings window edits. Until the saved ones arrive: the defaults. */
let settings: Settings = {
  ...DEFAULTS,
  // Remembered here too, so the window opens in its colours straight away.
  theme: localStorage.getItem(THEME_KEY) ?? DEFAULTS.theme,
  fontSize: Math.max(8, Math.min(32, Number(localStorage.getItem(FONT_KEY)) || DEFAULTS.fontSize)),
  uiFontSize: Math.max(10, Math.min(20, Number(localStorage.getItem(UI_FONT_KEY)) || DEFAULTS.uiFontSize)),
};
document.documentElement.style.setProperty("--ui-zoom", String(settings.uiFontSize / DEFAULTS.uiFontSize));

/** Zooms the terminal text in (+1), out (-1) or back to the default size (0). */
function zoom(step: number) {
  const fontSize = step === 0 ? DEFAULTS.fontSize : Math.max(8, Math.min(32, settings.fontSize + step));
  applySettings({ ...settings, fontSize });
  void saveSettings(settings);
}

let theme = applyTheme(settings.theme);

function applySettings(next: Settings) {
  settings = next;
  localStorage.setItem(THEME_KEY, settings.theme);
  localStorage.setItem(UI_FONT_KEY, String(settings.uiFontSize));
  // Everything around the terminals is scaled as a whole; they keep their own size.
  document.documentElement.style.setProperty("--ui-zoom", String(settings.uiFontSize / DEFAULTS.uiFontSize));
  theme = applyTheme(settings.theme);
  for (const pane of panes.values()) {
    pane.term.options.theme = theme.term;
    pane.term.options.fontFamily = settings.fontFamily || FONT_FAMILY_DEFAULT;
    pane.term.options.fontSize = settings.fontSize;
    pane.term.options.cursorBlink = settings.cursorBlink;
    // Hidden terminals refit when they are shown.
    if (pane.el.clientWidth > 0 && pane.el.clientHeight > 0) pane.fit.fit();
  }
  render();
}

onSettings(applySettings);
onSystemAppearance(() => applySettings(settings));
void loadSettings().then((saved) => {
  // First run with a Settings window: carry over the size chosen by zooming.
  if (saved) applySettings(saved);
  else void saveSettings(settings);
});

function createPane(id: string): Pane {
  const el = document.createElement("div");
  el.className = "pane";
  // In the document from the start, so the terminal can measure itself; the
  // session's view then moves it into its place.
  terminals.append(el);

  const term = new Terminal({
    fontFamily: settings.fontFamily || FONT_FAMILY_DEFAULT,
    fontSize: settings.fontSize,
    cursorBlink: settings.cursorBlink,
    scrollback: settings.scrollback,
    macOptionIsMeta: true,
    theme: theme.term,
    // Links a program marks itself (OSC 8), e.g. a file name that leads to a web page.
    linkHandler: {
      activate: (event, uri) => openLink(event, uri),
      hover: (_event, uri) => hoverLink(uri),
      leave: () => hoverLink(""),
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  // Web addresses in the output.
  term.loadAddon(new WebLinksAddon(openLink, { hover: (_event, uri) => hoverLink(uri), leave: () => hoverLink("") }));
  term.open(el);
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    // The DOM renderer is the fallback.
  }

  const pane: Pane = { id, el, term, fit, gen: 0, state: "idle", replaying: false };
  term.onData((data) => {
    if (pane.state === "attached" && !pane.replaying) void invoke("pty_write", { session: id, data });
  });
  term.onResize(({ cols, rows }) => {
    if (pane.state === "attached") void invoke("pty_resize", { session: id, cols, rows });
  });
  // Refit whenever its share of the window changes: a divider dragged, the
  // feed opened, the window resized, its view shown.
  new ResizeObserver(() => {
    if (panes.get(id) === pane && el.clientWidth > 0 && el.clientHeight > 0) fit.fit();
  }).observe(el);
  panes.set(id, pane);
  return pane;
}

function removePane(pane: Pane) {
  pane.gen++;
  pane.term.dispose();
  pane.el.remove();
  panes.delete(pane.id);
  void invoke("detach", { session: pane.id });
}

async function attachPane(pane: Pane) {
  const gen = ++pane.gen;
  pane.state = "attaching";
  lastError = "";
  // The daemon replays the scrollback, so start from an empty screen.
  pane.term.reset();

  const onData = new Channel<ArrayBuffer>();
  // The first frame after attaching is the replay.
  pane.replaying = true;
  let first = true;
  onData.onmessage = (chunk) => {
    if (gen !== pane.gen) return;
    if (first) {
      first = false;
      pane.term.write(new Uint8Array(chunk), () => {
        if (gen === pane.gen) pane.replaying = false;
      });
    } else {
      pane.term.write(new Uint8Array(chunk));
    }
  };
  const onEvent = new Channel<UiEvent>();
  onEvent.onmessage = (event) => {
    if (gen !== pane.gen) return;
    if (event.type === "attached") {
      pane.state = "attached";
    } else if (event.type === "error") {
      pane.state = "idle";
      lastError = event.message;
    } else if (event.type === "exited" || event.type === "disconnected") {
      // Either the session list drops it, or the watch connection reconnects.
      pane.state = "idle";
    }
    renderStatus();
  };

  try {
    await invoke("attach", {
      session: pane.id,
      cols: pane.term.cols,
      rows: pane.term.rows,
      onData,
      onEvent,
    });
  } catch (err) {
    if (gen !== pane.gen) return;
    pane.state = "idle";
    lastError = String(err);
  }
  renderStatus();
}

// --- Split terminals ----------------------------------------------------------

/** How a session's terminals are arranged: one terminal, or a row or column
 *  of arrangements with their relative sizes. */
type Layout = { leaf: string } | { dir: "row" | "col"; kids: Layout[]; sizes: number[] };

const LAYOUT_KEY = "paddock.layouts";
/** Arrangements of sessions that have more than one terminal, by session. */
const layouts: Record<string, Layout> = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}");
/** The element showing each session's terminals, and the arrangement it was built from. */
const views = new Map<string, HTMLElement>();
const built = new Map<string, string>();
/** The terminal that has the keyboard in each session. */
const focused = new Map<string, string>();
/** A split that was asked for and whose new terminal has not appeared yet. */
let pendingSplit: { host: string; target: string; dir: "row" | "col" } | null = null;

function saveLayouts() {
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(layouts));
}

/** The sessions listed in the sidebar: everything but extra terminals. */
function tops(): SessionInfo[] {
  return sessions.filter((s) => !s.pane_of);
}

/** The session whose view shows terminal `id`. */
function hostOf(id: string): string {
  return sessions.find((s) => s.id === id)?.pane_of ?? id;
}

function layoutOf(host: string): Layout {
  return layouts[host] ?? { leaf: host };
}

function leaves(node: Layout): string[] {
  return "leaf" in node ? [node.leaf] : node.kids.flatMap(leaves);
}

/** Scales the sizes of a split's sides to average 1. They are flex weights,
 *  and weights adding up to less than 1 leave part of the space unused: after
 *  halving a side and closing its neighbours, the last terminal stopped short
 *  of the window's edge. */
function fill(sizes: number[]): number[] {
  const clean = sizes.map((size) => (Number.isFinite(size) && size > 0 ? size : 1));
  const total = clean.reduce((sum, size) => sum + size, 0);
  // Left alone when already right: a view is rebuilt whenever its sizes change at all.
  if (Math.abs(total - clean.length) < 1e-6) return clean;
  return clean.map((size) => (size * clean.length) / total);
}

/** Drops terminals that no longer exist, folding away splits left with one side. */
function prune(node: Layout, keep: Set<string>): Layout | null {
  if ("leaf" in node) return keep.has(node.leaf) ? node : null;
  const kids: Layout[] = [];
  const sizes: number[] = [];
  node.kids.forEach((kid, i) => {
    const kept = prune(kid, keep);
    if (kept) {
      kids.push(kept);
      sizes.push(node.sizes[i] ?? 1);
    }
  });
  if (kids.length === 0) return null;
  if (kids.length === 1) return kids[0];
  node.kids = kids;
  node.sizes = fill(sizes);
  return node;
}

/** Puts terminal `id` beside `target`, taking half of its space. */
function place(node: Layout, target: string, id: string, dir: "row" | "col"): Layout {
  if ("leaf" in node) {
    return node.leaf === target ? { dir, kids: [node, { leaf: id }], sizes: [1, 1] } : node;
  }
  const at = node.kids.findIndex((kid) => "leaf" in kid && kid.leaf === target);
  if (at >= 0 && node.dir === dir) {
    const half = node.sizes[at] / 2;
    node.sizes[at] = half;
    node.kids.splice(at + 1, 0, { leaf: id });
    node.sizes.splice(at + 1, 0, half);
    node.sizes = fill(node.sizes);
  } else {
    node.kids = node.kids.map((kid) => place(kid, target, id, dir));
  }
  return node;
}

type Zone = "left" | "right" | "top" | "bottom" | "center";
type Side = Exclude<Zone, "center">;

/** The arrangement with terminals `a` and `b` in each other's places. The
 *  sizes belong to the places, so they stay where they are. */
function swapPanes(layout: Layout, a: string, b: string): Layout {
  const all = leaves(layout);
  if (a === b || !all.includes(a) || !all.includes(b)) return layout;
  const swap = (node: Layout): Layout =>
    "leaf" in node
      ? { leaf: node.leaf === a ? b : node.leaf === b ? a : node.leaf }
      : { dir: node.dir, kids: node.kids.map(swap), sizes: [...node.sizes] };
  return swap(layout);
}

/** The arrangement with terminal `id` added before or after `target`, taking
 *  half of its space, as place() does for a new terminal. */
function beside(node: Layout, target: string, id: string, dir: "row" | "col", before: boolean): Layout {
  if ("leaf" in node) {
    if (node.leaf !== target) return node;
    return { dir, kids: before ? [{ leaf: id }, node] : [node, { leaf: id }], sizes: [1, 1] };
  }
  const at = node.kids.findIndex((kid) => "leaf" in kid && kid.leaf === target);
  if (at < 0 || node.dir !== dir) {
    return { dir: node.dir, kids: node.kids.map((kid) => beside(kid, target, id, dir, before)), sizes: [...node.sizes] };
  }
  const kids = [...node.kids];
  const sizes = [...node.sizes];
  const half = sizes[at] / 2;
  sizes[at] = half;
  kids.splice(before ? at : at + 1, 0, { leaf: id });
  sizes.splice(at, 0, half);
  return { dir: node.dir, kids, sizes: fill(sizes) };
}

/** The arrangement after dropping terminal `id` on `target`: on a side, it
 *  leaves its place and goes to that side of the target; on the centre, the
 *  two change places. The same arrangement when there is nothing to do. */
function movePane(layout: Layout, id: string, target: string, zone: Zone): Layout {
  const all = leaves(layout);
  if (id === target || !all.includes(id) || !all.includes(target)) return layout;
  if (zone === "center") return swapPanes(layout, id, target);
  // A copy, since prune() changes the tree it is given.
  const copy: Layout = JSON.parse(JSON.stringify(layout));
  const rest = prune(copy, new Set(all.filter((leaf) => leaf !== id)));
  if (!rest) return layout;
  const across = zone === "left" || zone === "right";
  return beside(rest, target, id, across ? "row" : "col", zone === "left" || zone === "top");
}

/** Which part of a box a point is in: a side when within a quarter of that
 *  edge (the nearest one, in a corner), or else the centre. */
function zoneAt(box: { left: number; top: number; width: number; height: number }, x: number, y: number): Zone {
  const fx = (x - box.left) / box.width;
  const fy = (y - box.top) / box.height;
  const edges: [number, Side][] = [
    [fx, "left"],
    [1 - fx, "right"],
    [fy, "top"],
    [1 - fy, "bottom"],
  ];
  const [least, side] = edges.reduce((a, b) => (b[0] < a[0] ? b : a));
  return least < 0.25 ? side : "center";
}

interface Edges {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The terminal next to `id` on one side, going by where they are on screen:
 *  the nearest one beyond that edge that it shares part of the edge with,
 *  and of several, the one sharing the most. */
function neighbour(boxes: Edges[], id: string, side: Side): string | null {
  const me = boxes.find((box) => box.id === id);
  if (!me) return null;
  const across = side === "left" || side === "right";
  let best: string | null = null;
  let bestGap = Infinity;
  let bestShared = 0;
  for (const box of boxes) {
    if (box.id === id) continue;
    const gap =
      side === "left" ? me.left - box.right
      : side === "right" ? box.left - me.right
      : side === "top" ? me.top - box.bottom
      : box.top - me.bottom;
    const shared = across
      ? Math.min(me.bottom, box.bottom) - Math.max(me.top, box.top)
      : Math.min(me.right, box.right) - Math.max(me.left, box.left);
    // A pixel of slack: boxes are not on whole pixels.
    if (gap < -1 || shared <= 1) continue;
    if (gap < bestGap - 1 || (gap <= bestGap + 1 && shared > bestShared)) {
      best = box.id;
      bestGap = gap;
      bestShared = shared;
    }
  }
  return best;
}

/** Brings every arrangement in line with the terminals that exist. Returns
 *  true when a split that was asked for has just been placed. */
function reconcile(): boolean {
  const top = tops();
  let placed = false;
  // A session whose first terminal closed lives on under another id.
  for (const key of Object.keys(layouts)) {
    if (top.some((s) => s.id === key)) continue;
    const heir = top.find((s) => leaves(layouts[key]).includes(s.id));
    if (heir && !layouts[heir.id]) {
      layouts[heir.id] = layouts[key];
      const focus = focused.get(key);
      if (focus) focused.set(heir.id, focus);
      if (activeId === key) activeId = heir.id;
    }
    delete layouts[key];
  }
  for (const host of top) {
    const members = [host.id, ...sessions.filter((s) => s.pane_of === host.id).map((s) => s.id)];
    let tree = prune(layoutOf(host.id), new Set(members)) ?? { leaf: host.id };
    for (const id of members) {
      if (leaves(tree).includes(id)) continue;
      const split = pendingSplit;
      if (split && split.host === host.id && id !== host.id && leaves(tree).includes(split.target)) {
        tree = place(tree, split.target, id, split.dir);
        focused.set(host.id, id);
        pendingSplit = null;
        placed = true;
      } else {
        // Not asked for from here (another window, an older layout): add it at the side.
        tree = { dir: "row", kids: [tree, { leaf: id }], sizes: fill([3, 1]) };
      }
    }
    if ("leaf" in tree) delete layouts[host.id];
    else layouts[host.id] = tree;
  }
  saveLayouts();
  for (const [host, view] of [...views]) {
    if (!top.some((s) => s.id === host)) {
      view.remove();
      views.delete(host);
      built.delete(host);
      focused.delete(host);
    }
  }
  return placed;
}

/** The terminal filling its session's whole view for now, per session. */
const zoomed = new Map<string, string>();

/** Marks the view and its cells to match `zoomed`. Zoom ends by itself when
 *  the terminal is gone or is the only one left. */
function applyZoom(host: string) {
  const view = views.get(host);
  if (!view) return;
  const all = leaves(layoutOf(host));
  let id = zoomed.get(host);
  if (id && (all.length < 2 || !all.includes(id))) {
    zoomed.delete(host);
    id = undefined;
  }
  view.classList.toggle("zoomed", id !== undefined);
  for (const cell of view.querySelectorAll<HTMLElement>(".cell")) {
    cell.classList.toggle("zoom", cell.dataset.id === id);
  }
}

/** Lets one terminal of a split session fill the view, or puts it back. */
function toggleZoom(host = activeId, id = host ? focusedPane(host) : null) {
  if (!host || !id) return;
  if (zoomed.get(host) === id) zoomed.delete(host);
  else zoomed.set(host, id);
  applyZoom(host);
  markFocus(host, id);
  if (host === activeId) focusActive();
}

/** A terminal's hover buttons: move, zoom, split right, split down, close. */
function paneTools(host: string, id: string): HTMLElement {
  const tools = el("div", "tools");
  const button = (label: string, title: string, className: string, act: (b: HTMLButtonElement) => void) => {
    const b = el("button", className);
    b.type = "button";
    b.textContent = label;
    b.title = title;
    // Keep the keyboard in the terminal.
    b.addEventListener("mousedown", (event) => event.preventDefault());
    b.addEventListener("click", (event) => {
      event.stopPropagation();
      act(b);
    });
    tools.append(b);
    return b;
  };
  // Moved by pressing on the grip and dragging; a click alone does nothing.
  button("⠿", "Drag to move this terminal", "grip", () => {}).addEventListener("pointerdown", (down) =>
    startMove(host, id, down),
  );
  button("⤢", isMac ? "Zoom this terminal, or put it back (⇧⌘↩)" : "Zoom this terminal, or put it back (Ctrl+Shift+Enter)", "z", () =>
    toggleZoom(host, id),
  );
  button("◫", isMac ? "Split right (⌘D)" : "Split right (Ctrl+Shift+D)", "", () => split("row", host, id));
  button("⊟", isMac ? "Split down (⇧⌘D)" : "Split down (Ctrl+Shift+Alt+D)", "", () => split("col", host, id));
  const close = button("×", "Close this terminal", "x", () => {
    const s = sessions.find((x) => x.id === id);
    const busy = s?.running && (s.command !== null || s.claude !== null);
    if (busy && !close.classList.contains("confirm")) {
      close.classList.add("confirm");
      close.textContent = "close?";
      return;
    }
    void invoke("close_session", { session: id });
  });
  tools.addEventListener("mouseleave", () => {
    close.classList.remove("confirm");
    close.textContent = "×";
  });
  return tools;
}

/** Lets the divider after child `i` of a split be dragged. */
function makeGutter(host: string, node: Extract<Layout, { dir: string }>, i: number): HTMLElement {
  const gutter = el("div", "gutter");
  gutter.addEventListener("pointerdown", (down) => {
    const a = gutter.previousElementSibling as HTMLElement;
    const b = gutter.nextElementSibling as HTMLElement;
    const across = node.dir === "row";
    const sizeA = across ? a.offsetWidth : a.offsetHeight;
    const total = sizeA + (across ? b.offsetWidth : b.offsetHeight);
    const weight = node.sizes[i] + node.sizes[i + 1];
    const start = across ? down.clientX : down.clientY;
    const least = Math.min(60, total / 2);
    down.preventDefault();
    gutter.setPointerCapture(down.pointerId);
    gutter.classList.add("dragging");

    const move = (event: PointerEvent) => {
      const moved = (across ? event.clientX : event.clientY) - start;
      const next = Math.max(least, Math.min(total - least, sizeA + moved));
      node.sizes[i] = (weight * next) / total;
      node.sizes[i + 1] = weight - node.sizes[i];
      a.style.flex = `${node.sizes[i]} 1 0px`;
      b.style.flex = `${node.sizes[i + 1]} 1 0px`;
    };
    const up = () => {
      gutter.removeEventListener("pointermove", move);
      gutter.removeEventListener("pointerup", up);
      gutter.removeEventListener("pointercancel", up);
      gutter.classList.remove("dragging");
      saveLayouts();
      built.set(host, JSON.stringify(layoutOf(host)));
    };
    gutter.addEventListener("pointermove", move);
    gutter.addEventListener("pointerup", up);
    gutter.addEventListener("pointercancel", up);
  });
  return gutter;
}

function buildNode(host: string, node: Layout): HTMLElement {
  if ("leaf" in node) {
    const id = node.leaf;
    const cell = el("div", "cell");
    cell.dataset.id = id;
    const pane = panes.get(id) ?? createPane(id);
    cell.append(pane.el, paneTools(host, id));
    cell.append(paneTag(host, id));
    // Capture phase: the terminal handles the click itself afterwards.
    cell.addEventListener("mousedown", () => markFocus(host, id), true);
    return cell;
  }
  const box = el("div", "split");
  box.dataset.dir = node.dir;
  node.kids.forEach((kid, i) => {
    if (i > 0) box.append(makeGutter(host, node, i - 1));
    const child = buildNode(host, kid);
    child.style.flex = `${node.sizes[i]} 1 0px`;
    box.append(child);
  });
  return box;
}

/** Builds or rebuilds a session's view if its arrangement changed. */
function syncView(host: string): boolean {
  const tree = layoutOf(host);
  const shape = JSON.stringify(tree);
  let view = views.get(host);
  if (view && built.get(host) === shape) return false;
  if (!view) {
    view = el("div", "view");
    view.hidden = true;
    terminals.append(view);
    views.set(host, view);
  }
  view.classList.toggle("multi", !("leaf" in tree));
  view.replaceChildren(buildNode(host, tree));
  built.set(host, shape);
  applyZoom(host);
  markFocus(host, focusedPane(host));
  return true;
}

/** The terminal that has, or should get, the keyboard in a session. */
function focusedPane(host: string): string {
  const all = leaves(layoutOf(host));
  const id = focused.get(host);
  return id && all.includes(id) ? id : all[0];
}

function markFocus(host: string, id: string) {
  focused.set(host, id);
  for (const cell of views.get(host)?.querySelectorAll<HTMLElement>(".cell") ?? []) {
    cell.classList.toggle("focused", cell.dataset.id === id);
  }
  // The sidebar marks which of the session's terminals has the focus.
  const row = rows.get(host);
  if (row) updateTerms(row);
  renderStatus();
}

function focusActive() {
  if (activeId) panes.get(focusedPane(activeId))?.term.focus();
}

/** Makes sure the active session's terminals are built, sized and attached. */
function showActive(grabFocus: boolean) {
  if (!activeId) return;
  const host = activeId;
  const rebuilt = syncView(host);
  for (const [id, view] of views) view.hidden = id !== host;
  for (const id of leaves(layoutOf(host))) {
    const pane = panes.get(id);
    if (!pane) continue;
    if (pane.state === "idle" && connected) {
      pane.fit.fit();
      void attachPane(pane);
    }
  }
  // Rebuilding moves the terminals, which drops the keyboard focus.
  if (grabFocus || rebuilt) focusActive();
}

/** Shows a session, attaching it (which starts or restores it) if needed.
 *  Given one of a session's extra terminals, shows the session with the
 *  keyboard in that terminal. */
function activate(id: string) {
  const host = hostOf(id);
  activeId = host;
  localStorage.setItem(ACTIVE_KEY, host);
  // Going to a session in a folded project unfolds it.
  if (collapsed.delete(groupOf.get(host) ?? "")) {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  }
  if (id !== host) focused.set(host, id);
  // Looking at a session is reading what it had for you.
  for (const s of sessions) if ((s.pane_of ?? s.id) === host) unread.delete(s.id);
  showActive(true);
  markFocus(host, focusedPane(host));
  render();
}

function newSession() {
  const cwd = sessions.find((s) => s.id === activeId)?.cwd ?? null;
  invoke("create_session", { cwd, paneOf: null }).catch(complain);
}

/** Opens another terminal beside (`row`) or below (`col`) one of a session's. */
function split(dir: "row" | "col", host = activeId, target = host ? focusedPane(host) : null) {
  if (!host || !target || !connected) return;
  // The new terminal has to be seen.
  zoomed.delete(host);
  const cwd = sessions.find((s) => s.id === target)?.cwd ?? null;
  pendingSplit = { host, target, dir };
  invoke("create_session", { cwd, paneOf: host }).catch((err) => {
    pendingSplit = null;
    complain(err);
  });
}

/** Shows and saves a session's terminals rearranged, with the keyboard in
 *  terminal `id`. The terminals themselves are only put in other cells. */
function rearrange(host: string, tree: Layout, id: string) {
  if ("leaf" in tree || JSON.stringify(tree) === JSON.stringify(layoutOf(host))) return;
  layouts[host] = tree;
  saveLayouts();
  focused.set(host, id);
  if (host === activeId) showActive(true);
  else syncView(host);
}

/** Changes places between the terminal with the keyboard and the one next
 *  to it on a side, if there is one. Not while a terminal is zoomed: the
 *  others are out of sight. */
function moveFocused(side: Side) {
  const host = activeId;
  const view = host ? views.get(host) : undefined;
  if (!host || !view || zoomed.has(host)) return;
  const id = focusedPane(host);
  const boxes = [...view.querySelectorAll<HTMLElement>(".cell")].map((cell) => {
    const r = cell.getBoundingClientRect();
    return { id: cell.dataset.id!, left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  });
  const other = neighbour(boxes, id, side);
  if (other) rearrange(host, swapPanes(layoutOf(host), id, other), id);
}

/** Follows a drag that started on a terminal's grip: shows where it would
 *  land, and on release moves it there. Esc, or letting go anywhere that is
 *  not another terminal, leaves everything as it was. */
function startMove(host: string, id: string, down: PointerEvent) {
  const view = views.get(host);
  const grip = down.currentTarget as HTMLElement;
  if (!view || down.button !== 0 || zoomed.has(host) || view.classList.contains("moving")) return;
  // No text selection, and no mouse events made from this pointer's: a
  // program in a terminal may have asked to be told about the mouse.
  down.preventDefault();
  grip.setPointerCapture(down.pointerId);
  view.classList.add("moving");
  const mark = el("div", "drop");
  let aim: { target: string; zone: Zone } | null = null;
  for (const cell of view.querySelectorAll<HTMLElement>(".cell")) {
    cell.classList.toggle("moved", cell.dataset.id === id);
  }

  // By the cells' boxes: the element under the pointer would be the grip,
  // which has the pointer for itself until the drag ends.
  const point = (event: PointerEvent) => {
    aim = null;
    for (const cell of view.querySelectorAll<HTMLElement>(".cell")) {
      const r = cell.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX >= r.right || event.clientY < r.top || event.clientY >= r.bottom) {
        continue;
      }
      if (cell.dataset.id !== id) {
        aim = { target: cell.dataset.id!, zone: zoneAt(r, event.clientX, event.clientY) };
        mark.dataset.zone = aim.zone;
        if (mark.parentElement !== cell) cell.append(mark);
      }
      break;
    }
    if (!aim) mark.remove();
  };
  const end = (drop: boolean) => {
    window.removeEventListener("pointermove", point, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", cancel, true);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("keydown", key, true);
    if (grip.hasPointerCapture(down.pointerId)) grip.releasePointerCapture(down.pointerId);
    mark.remove();
    view.classList.remove("moving");
    for (const cell of view.querySelectorAll(".cell.moved")) cell.classList.remove("moved");
    const before = layoutOf(host);
    const after = drop && aim ? movePane(before, id, aim.target, aim.zone) : before;
    if (after !== before) rearrange(host, after, id);
    // Pressing on the grip marked its terminal; the keyboard goes with the mark.
    if (host === activeId) focusActive();
  };
  const up = (event: PointerEvent) => {
    point(event);
    end(true);
  };
  const cancel = () => end(false);
  const key = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // This Esc is for the drag, not for the terminal.
    event.preventDefault();
    event.stopPropagation();
    end(false);
  };
  // On the window: they still arrive if the view is rebuilt under the drag
  // (a terminal closing) and the grip, with its hold on the pointer, is gone.
  window.addEventListener("pointermove", point, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("blur", cancel);
  window.addEventListener("keydown", key, true);
}

/** How deep each session sits under the one that spawned it. */
const depths = new Map<string, number>();

/** A sidebar group: the sessions of one repository, workers included. */
interface Group {
  /** The repository's folder; empty for sessions outside any repository. */
  key: string;
  ids: string[];
}
let groups: Group[] = [];
/** The group each session is listed under: that of its coordinator. */
const groupOf = new Map<string, string>();

const COLLAPSED_KEY = "paddock.collapsed-projects";
const collapsed = new Set<string>(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[]);

/** Puts each worker right after its coordinator and each coordinator with its
 *  project, and records the nesting. */
function nest(list: SessionInfo[]): SessionInfo[] {
  depths.clear();
  groupOf.clear();
  groups = [];
  const place = (s: SessionInfo, depth: number, group: Group) => {
    if (depths.has(s.id)) return;
    depths.set(s.id, depth);
    groupOf.set(s.id, group.key);
    group.ids.push(s.id);
    for (const child of list) if (child.parent === s.id) place(child, depth + 1, group);
  };
  const root = (s: SessionInfo) => {
    // An extra terminal goes wherever the session showing it goes.
    const key = (list.find((x) => x.id === s.pane_of) ?? s).project ?? "";
    let group = groups.find((g) => g.key === key);
    if (!group) groups.push((group = { key, ids: [] }));
    place(s, 0, group);
  };
  for (const s of list) if (!s.parent || !list.some((p) => p.id === s.parent)) root(s);
  for (const s of list) root(s);
  // Sessions outside any repository come last.
  groups.sort((a, b) => Number(a.key === "") - Number(b.key === ""));
  return groups.flatMap((g) => g.ids.map((id) => list.find((s) => s.id === id)!));
}

/** A project's name: its folder, or more of the path when two share a name. */
function projectName(key: string): string {
  const given = settings.projectNames[key];
  if (given) return given;
  if (key === "") return "Other";
  const base = key.split("/").filter(Boolean).pop() ?? key;
  const shared = groups.some((g) => g.key !== key && g.key.split("/").filter(Boolean).pop() === base);
  return shared ? tilde(key) : base;
}

function onSessions(next: SessionInfo[]) {
  next = nest(next);
  trackAttention(next);
  sessions = next;
  for (const pane of [...panes.values()]) {
    if (!next.some((s) => s.id === pane.id)) removePane(pane);
  }
  const placed = reconcile();
  const top = tops();
  if (!top.some((s) => s.id === activeId)) {
    activeId = top[0]?.id ?? null;
  }
  if (activeId) {
    const view = views.get(activeId);
    if (!view || view.hidden) activate(activeId);
    // Also after a reconnect, when the terminals are stale and must attach again.
    else showActive(placed);
  }
  render();
}

async function watch() {
  const gen = ++watchGen;
  outdated = "";
  const onEvent = new Channel<UiEvent>();
  onEvent.onmessage = (event) => {
    if (gen !== watchGen) return;
    switch (event.type) {
      case "sessions": {
        const reconnected = !connected;
        connected = true;
        onSessions(event.sessions);
        if (reconnected && followed) openFeed(followed.session, followed.agent);
        break;
      }
      case "created":
        // An extra terminal was put in place when the session list announced it.
        if (!sessions.find((s) => s.id === event.session)?.pane_of) {
          pendingSplit = null;
          activate(event.session);
        }
        break;
      case "error":
        lastError = event.message;
        renderStatus();
        break;
      case "disconnected":
        lostDaemon("lost the daemon, reconnecting");
        break;
      case "outdated":
        outdated = `the background service is from another build (protocol ${event.daemon}, app ${event.app}). Restart it from Settings > Setup (this ends its shells)`;
        renderStatus();
        break;
    }
  };
  try {
    await invoke("watch", { onEvent });
  } catch (err) {
    if (gen === watchGen) lostDaemon(String(err));
  }
}

function lostDaemon(message: string) {
  connected = false;
  lastError = message;
  for (const pane of panes.values()) {
    pane.gen++;
    pane.state = "idle";
  }
  renderStatus();
  const gen = watchGen;
  window.setTimeout(() => {
    if (gen === watchGen) void watch();
  }, RETRY_MS);
}

function tilde(path: string): string {
  return home && (path === home || path.startsWith(home + "/")) ? "~" + path.slice(home.length) : path;
}

function describe(s: SessionInfo): { title: string; sub: string; state: string } {
  const dir = s.branch ? `${tilde(s.cwd)} ⎇ ${s.branch}` : tilde(s.cwd);
  const folder = tilde(s.cwd).split("/").filter(Boolean).pop() ?? tilde(s.cwd);
  const base = s.name ?? (s.branch ? `${folder} ⎇ ${s.branch}` : folder);
  if (!s.running) {
    const sub = s.claude ? `${dir} · resumes claude` : `${dir} · stopped`;
    return { title: base, sub, state: "stopped" };
  }
  if (s.claude) {
    const need = attention(s);
    const busy = s.claude.status === "busy";
    let doing = busy ? (s.claude.activity ?? "working") : (s.claude.status ?? "running");
    let state = busy ? "busy" : "running";
    if (need?.kind === "approval") {
      doing = need.text;
      state = "approval";
    } else if (need?.kind === "turn") {
      doing = "your turn";
      state = "turn";
    }
    return { title: s.name ?? s.claude.name ?? "claude", sub: `${dir} · ${doing}`, state };
  }
  return { title: base, sub: s.command ? `${dir} · ${s.command}` : dir, state: "running" };
}

/** "claude-fable-5-2" as "fable-5-2". */
function shortModel(model: string): string {
  return model.replace(/^claude-/, "");
}

/** 293607 as "294k", 1000000 as "1M". */
function tokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/** Model, context use and effort on one line; empty when nothing is known yet. */
function modelLine(info: {
  model?: string | null;
  context_tokens?: number | null;
  context_window?: number | null;
  effort?: string | null;
}): { text: string; fill: number | null } {
  const parts: string[] = [];
  let fill: number | null = null;
  if (info.model) parts.push(shortModel(info.model));
  if (info.context_tokens) {
    if (info.context_window) {
      fill = Math.min(1, info.context_tokens / info.context_window);
      parts.push(`${tokens(info.context_tokens)} / ${tokens(info.context_window)} (${Math.round(fill * 100)}%)`);
    } else {
      parts.push(`${tokens(info.context_tokens)} context`);
    }
  }
  if (info.effort) parts.push(info.effort);
  return { text: parts.join(" · "), fill };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

/** Writes only on change, so an unchanged row is never touched. */
function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

/** Puts `nodes` in `parent` in order, moving only what is out of place. */
function arrange(parent: HTMLElement, nodes: HTMLElement[]) {
  nodes.forEach((node, i) => {
    if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null);
  });
  while (parent.children.length > nodes.length) parent.lastElementChild!.remove();
}

const DISMISSED_KEY = "paddock.dismissed";
/** Finished subagents the user removed from the list, as `conversation:agent`. */
const dismissed = new Set<string>(JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]") as string[]);

/** Hides finished subagents of one conversation; they come back only if they run again. */
function dismiss(conversation: string, agents: AgentInfo[]) {
  for (const agent of agents) {
    if (agent.status !== "running") dismissed.add(`${conversation}:${agent.id}`);
  }
  localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissed]));
  render();
}

/** Whatever lists the subagents of one Claude Code: a session, or one of its extra terminals. */
interface AgentList {
  info: SessionInfo;
  agents: HTMLElement;
  agentRows: Map<string, AgentRow>;
  folded: HTMLElement;
  clear: HTMLElement;
}

interface TermRow extends AgentList {
  item: HTMLElement;
  marker: HTMLElement;
  title: HTMLElement;
  sub: HTMLElement;
  /** Holds `agents` in the list of terminals, right under this one. */
  nest: HTMLElement;
}

interface AgentRow {
  item: HTMLElement;
  dismiss: HTMLButtonElement;
  marker: HTMLElement;
  title: HTMLElement;
  sub: HTMLElement;
  count: HTMLElement;
}

/** The sidebar entry for one session. Rows are kept and updated in place:
 *  the list refreshes every second while agents work, and rebuilding it would
 *  swallow clicks and reset the close confirmation. */
interface Row extends AgentList {
  item: HTMLElement;
  head: HTMLElement;
  marker: HTMLElement;
  title: HTMLElement;
  sub: HTMLElement;
  meta: HTMLElement;
  gauge: HTMLElement;
  gaugeFill: HTMLElement;
  close: HTMLButtonElement;
  /** Opens what the session changed in its checkout. Hidden outside a repository. */
  changes: HTMLButtonElement;
  /** The session's extra terminals that run Claude Code, one line each. */
  terms: HTMLElement;
  termRows: Map<string, TermRow>;
}

const rows = new Map<string, Row>();

function createRow(info: SessionInfo): Row {
  const item = el("li", "session");
  const head = el("div", "head");
  const marker = el("span", "dot");
  const text = el("div", "text");
  const title = el("div", "title");
  const sub = el("div", "sub");
  const close = el("button", "close");
  const terms = el("ul", "agents");
  const agents = el("ul", "agents");
  const folded = el("li", "folded");
  const clear = el("li", "clear");
  const meta = el("div", "meta");
  const gauge = el("div", "gauge");
  const gaugeFill = el("div", "gauge-fill");
  gauge.append(gaugeFill);
  text.append(title, sub, meta);
  const changes = el("button", "changes");
  changes.type = "button";
  changes.textContent = "±";
  changes.title = "What this session changed";
  head.append(marker, text, changes, close, gauge);
  item.append(head, terms, agents);

  close.type = "button";
  close.textContent = "×";
  close.title = "Close session";
  const row: Row = { info, item, head, marker, title, sub, meta, gauge, gaugeFill, close, changes, terms, termRows: new Map(), agents, agentRows: new Map(), folded, clear };
  clear.addEventListener("click", () => clearFinished(row));

  changes.addEventListener("click", (event) => {
    event.stopPropagation();
    void showChanges(row.info.id);
  });
  head.addEventListener("click", () => activate(row.info.id));
  title.addEventListener("dblclick", () => renameSession(row.info.id, title));
  head.addEventListener("contextmenu", (event) => sessionMenu(event, row.info.id, title));
  head.addEventListener("mouseleave", () => {
    close.classList.remove("confirm");
    close.textContent = "×";
  });
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    // A session with something running in it takes a second click.
    const s = row.info;
    const extra = sessions.filter((x) => x.pane_of === s.id);
    const busy = [s, ...extra].some((x) => x.running && (x.command !== null || x.claude !== null));
    if (busy && !close.classList.contains("confirm")) {
      close.classList.add("confirm");
      close.textContent = "close?";
      return;
    }
    // Its extra terminals first, or one of them would take its place.
    void (async () => {
      for (const x of [...extra, s]) await invoke("close_session", { session: x.id });
    })();
  });
  return row;
}

function clearFinished(owner: AgentList) {
  const claude = owner.info.claude;
  if (claude) dismiss(claude.session_id, claude.agents);
}

/** A heading over the subagents of one type. */
interface KindRow {
  item: HTMLElement;
  name: HTMLElement;
  count: HTMLElement;
}

const kindRows = new WeakMap<AgentList, Map<string, KindRow>>();
const KINDS_KEY = "paddock.collapsed-kinds";
const collapsedKinds = new Set<string>(JSON.parse(localStorage.getItem(KINDS_KEY) ?? "[]") as string[]);

function kindRow(row: AgentList, type: string): KindRow {
  let known = kindRows.get(row);
  if (!known) kindRows.set(row, (known = new Map()));
  let entry = known.get(type);
  if (!entry) {
    const item = el("li", "kind");
    const name = el("span", "name");
    const count = el("span", "count");
    item.append(el("span", "chevron"), name, count);
    item.addEventListener("click", () => {
      // Folded per session: the same type can matter in one and not in another.
      const key = `${row.info.id}:${type}`;
      if (!collapsedKinds.delete(key)) collapsedKinds.add(key);
      localStorage.setItem(KINDS_KEY, JSON.stringify([...collapsedKinds]));
      render();
    });
    entry = { item, name, count };
    known.set(type, entry);
  }
  return entry;
}

/** Lists the Claude Code conversations running in a session's extra terminals:
 *  without this, a split's Claude would be out of sight in the sidebar. */
function updateTerms(row: Row) {
  const host = row.info.id;
  const extra = sessions.filter((x) => x.pane_of === host && x.claude);
  for (const id of [...row.termRows.keys()]) {
    if (!extra.some((x) => x.id === id)) row.termRows.delete(id);
  }
  const nodes = extra.flatMap((x) => {
    let entry = row.termRows.get(x.id);
    if (!entry) {
      const item = el("li", "agent term");
      const marker = el("span", "dot");
      const text = el("div", "text");
      const title = el("div", "title");
      const sub = el("div", "sub");
      const nest = el("li", "nest");
      const agents = el("ul", "agents");
      const folded = el("li", "folded");
      const clear = el("li", "clear");
      text.append(title, sub);
      item.append(marker, text);
      nest.append(agents);
      const made: TermRow = { info: x, item, marker, title, sub, nest, agents, agentRows: new Map(), folded, clear };
      entry = made;
      row.termRows.set(x.id, made);
      item.addEventListener("click", () => activate(x.id));
      title.addEventListener("dblclick", () => renameSession(x.id, title));
      item.addEventListener("contextmenu", (event) => sessionMenu(event, x.id, title));
      clear.addEventListener("click", () => clearFinished(made));
    }
    entry.info = x;
    const { title, sub, state } = describe(x);
    const usage = modelLine(x.running && x.claude ? x.claude : {}).text;
    entry.item.classList.toggle("selected", host === activeId && focusedPane(host) === x.id);
    entry.item.dataset.attention =
      attention(x)?.kind === "approval" ? "asking" : unread.has(x.id) ? "unread" : "";
    entry.marker.dataset.state = state;
    if (!editing(entry.title)) setText(entry.title, title);
    paint(entry.item, x);
    setText(entry.sub, sub);
    entry.item.title = [x.cwd, sub, usage, "A terminal in this session: click to go to it"].filter(Boolean).join("\n");
    // Its subagents sit one step further in than the session's own.
    updateAgents(entry, 12);
    return entry.agents.children.length > 0 ? [entry.item, entry.nest] : [entry.item];
  });
  arrange(row.terms, nodes);
}

function updateAgents(row: AgentList, indent = 0) {
  const conversation = row.info.claude?.session_id ?? "";
  const all = row.info.claude?.agents ?? [];
  // An agent that starts running again is shown again.
  const agents = all.filter((a) => a.status === "running" || !dismissed.has(`${conversation}:${a.id}`));
  // Everything still running, plus the most recently finished few.
  const finished = agents.filter((a) => a.status !== "running");
  const hidden = new Set(finished.slice(0, Math.max(0, finished.length - FINISHED_SHOWN)).map((a) => a.id));
  const shown = agents.filter((a) => !hidden.has(a.id));

  for (const id of [...row.agentRows.keys()]) {
    if (!shown.some((a) => a.id === id)) row.agentRows.delete(id);
  }
  const nodes: HTMLElement[] = [];
  if (hidden.size > 0) {
    setText(row.folded, `${hidden.size} earlier finished`);
    if (indent) row.folded.style.paddingLeft = `${36 + indent}px`;
    nodes.push(row.folded);
  }
  // Many agents of several types read better under a heading per type.
  const typeOf = (a: AgentInfo) => a.agent_type ?? "agent";
  const types = [...new Set(shown.map(typeOf))];
  const byType = settings.groupAgents && shown.length >= GROUP_FROM && types.length > 1;
  const ordered = byType ? types.flatMap((t) => shown.filter((a) => typeOf(a) === t)) : shown;
  const attention = (a: AgentInfo) =>
    row.info.claude?.waiting && row.info.claude.waiting_agent === a.id
      ? "asking"
      : unreadAgents.has(`${conversation}:${a.id}`)
        ? "unread"
        : "";
  let heading = "";
  let folded = false;
  for (const agent of ordered) {
    if (byType && typeOf(agent) !== heading) {
      heading = typeOf(agent);
      const members = shown.filter((a) => typeOf(a) === heading);
      const running = members.filter((a) => a.status === "running").length;
      const kind = kindRow(row, heading);
      folded = collapsedKinds.has(`${row.info.id}:${heading}`);
      kind.item.classList.toggle("collapsed", folded);
      kind.item.classList.toggle("running", running > 0);
      kind.item.style.paddingLeft = `${20 + indent}px`;
      // A folded heading still says when an agent inside wants you.
      const marks = members.map(attention);
      kind.item.dataset.attention = !folded ? "" : marks.includes("asking") ? "asking" : marks.includes("unread") ? "unread" : "";
      setText(kind.name, heading);
      setText(kind.count, running > 0 ? `${running} of ${members.length} running` : String(members.length));
      nodes.push(kind.item);
    }
    if (byType && folded) continue;
    let entry = row.agentRows.get(agent.id);
    if (!entry) {
      const item = el("li", "agent");
      const marker = el("span", "dot");
      const text = el("div", "text");
      const title = el("div", "title");
      const sub = el("div", "sub");
      const count = el("span", "count");
      const remove = el("button", "dismiss");
      remove.type = "button";
      remove.textContent = "×";
      remove.title = "Remove from list";
      text.append(title, sub);
      item.append(marker, text, count, remove);
      entry = { item, marker, title, sub, count, dismiss: remove };
      row.agentRows.set(agent.id, entry);
      item.addEventListener("click", () => openFeed(row.info.id, agent.id));
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        const claude = row.info.claude;
        const current = claude?.agents.find((a) => a.id === agent.id);
        if (claude && current) dismiss(claude.session_id, [current]);
      });
    }
    entry.item.classList.toggle("selected", isFollowed(row.info.id, agent.id));
    entry.item.classList.toggle("running", agent.status === "running");
    entry.item.dataset.attention = attention(agent);
    const type = typeOf(agent);
    // Under a heading every agent sits one step in: who started whom is not known there.
    entry.item.style.paddingLeft = `${22 + indent + (byType ? 12 : (Math.max(1, agent.depth) - 1) * 12)}px`;
    entry.marker.dataset.state = agent.status === "running" ? "busy" : agent.status;
    setText(entry.title, agent.description ?? type);
    setText(entry.sub, byType ? (agent.activity ?? type) : agent.activity ? `${type} · ${agent.activity}` : type);
    entry.item.title = [agent.activity, modelLine(agent).text].filter(Boolean).join("\n");
    setText(entry.count, agent.tools > 0 ? String(agent.tools) : "");
    entry.count.title = `${agent.tools} tool calls`;
    nodes.push(entry.item);
  }
  if (finished.length > 0) {
    setText(row.clear, `Clear ${finished.length} finished`);
    if (indent) row.clear.style.paddingLeft = `${36 + indent}px`;
    nodes.push(row.clear);
  }
  arrange(row.agents, nodes);
}

/** Turns a project's name into a field. Enter or clicking away keeps the new
 *  name, Esc drops it, and an empty name brings back the folder's own. */
function renameProject(key: string, label: HTMLElement) {
  if (label.querySelector("input")) return;
  const input = document.createElement("input");
  input.type = "text";
  input.spellcheck = false;
  input.value = projectName(key);
  label.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep: boolean) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    input.remove();
    if (keep && name !== projectName(key)) {
      const projectNames = { ...settings.projectNames };
      if (name === "") delete projectNames[key];
      else projectNames[key] = name;
      settings = { ...settings, projectNames };
      void saveSettings(settings);
    }
    render();
    focusActive();
  };
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("keydown", (event) => {
    // Keep the app's shortcuts and the terminal out of it.
    event.stopPropagation();
    if (event.key !== "Enter" && event.key !== "Escape") return;
    // The field goes away and the terminal takes the focus: the key must not follow it there.
    event.preventDefault();
    finish(event.key === "Enter");
  });
  input.addEventListener("blur", () => finish(true));
}

// --- Names and colours of terminals -------------------------------------------

/** The colours a terminal can be given. The style sheet has a `--tag-…` for each. */
const COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"];
/** The longest name the daemon keeps. */
const NAME_MAX = 60;

/** True while the name in `label` is a field being typed in: it is then left alone. */
function editing(label: HTMLElement): boolean {
  return label.querySelector("input") !== null;
}

/** Marks `node` with a terminal's colour, for the style sheet to draw. */
function paint(node: HTMLElement, s: SessionInfo | undefined) {
  const color = s?.color && COLORS.includes(s.color) ? s.color : undefined;
  if (node.dataset.color === color) return;
  if (color) node.dataset.color = color;
  else delete node.dataset.color;
}

/** Asks the daemon to name or colour a terminal. A field left out is left
 *  alone, an empty one is cleared; the session list that follows shows it. */
function describeSession(id: string, change: { name?: string; color?: string }) {
  invoke("describe_session", { session: id, name: change.name ?? null, color: change.color ?? null }).catch(complain);
}

/** Turns a terminal's name into a field, as `renameProject` does for a
 *  project: Enter or clicking away keeps the new name, Esc drops it, and an
 *  empty name brings back the one the terminal has by itself. */
function renameSession(id: string, label: HTMLElement) {
  const session = sessions.find((s) => s.id === id);
  if (!session || editing(label)) return;
  const before = session.name ?? "";
  const input = document.createElement("input");
  input.type = "text";
  input.spellcheck = false;
  input.maxLength = NAME_MAX;
  input.value = before;
  // What it is called while it has no name of its own.
  input.placeholder = describe({ ...session, name: null }).title;
  label.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep: boolean) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    input.remove();
    if (keep && name !== before) describeSession(id, { name });
    render();
    focusActive();
  };
  // Not a click on the row, and not the start of another rename.
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("dblclick", (event) => event.stopPropagation());
  input.addEventListener("keydown", (event) => {
    // Keep the app's shortcuts and the terminal out of it.
    event.stopPropagation();
    if (event.key !== "Enter" && event.key !== "Escape") return;
    // The field goes away and the terminal takes the focus: the key must not follow it there.
    event.preventDefault();
    finish(event.key === "Enter");
  });
  input.addEventListener("blur", () => finish(true));
}

/** Closes the menu that is open, if one is. */
let closeMenu: ((refocus?: boolean) => void) | null = null;

/** Opens the menu of a terminal where it was right-clicked: rename it, or
 *  give it a colour. `label` is where its name is typed when renaming. */
function sessionMenu(event: MouseEvent, id: string, label: HTMLElement) {
  event.preventDefault();
  event.stopPropagation();
  closeMenu?.(false);
  const session = sessions.find((s) => s.id === id);
  if (!session) return;

  const menu = el("div", "");
  menu.id = "menu";
  const rename = el("button", "item");
  rename.type = "button";
  rename.textContent = "Rename…";
  const swatches = el("div", "swatches");
  const swatch = (color: string, title: string) => {
    const b = el("button", "swatch");
    b.type = "button";
    b.title = title;
    if (color) b.dataset.color = color;
    b.classList.toggle("on", (session.color ?? "") === color);
    b.addEventListener("click", () => {
      close();
      describeSession(id, { color });
    });
    swatches.append(b);
  };
  for (const color of COLORS) swatch(color, color[0].toUpperCase() + color.slice(1));
  swatch("", "No colour");
  menu.append(rename, swatches);

  const close = (refocus = true) => {
    menu.remove();
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("mousedown", onDown, true);
    window.removeEventListener("blur", onBlur);
    closeMenu = null;
    if (refocus) focusActive();
  };
  // Captured before the terminal sees the key: Esc is for the menu.
  const onKey = (key: KeyboardEvent) => {
    if (key.key !== "Escape") return;
    key.preventDefault();
    key.stopPropagation();
    close();
  };
  const onDown = (down: MouseEvent) => {
    if (menu.contains(down.target as Node)) return;
    close(false);
    // Once the click has put the keyboard where it puts it: back to the
    // terminal, unless it went into a field.
    window.setTimeout(() => {
      if (!closeMenu && document.activeElement === document.body) focusActive();
    }, 0);
  };
  const onBlur = () => close(false);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("mousedown", onDown, true);
  window.addEventListener("blur", onBlur);
  closeMenu = close;

  rename.addEventListener("click", () => {
    // The field takes the keyboard, not the terminal.
    close(false);
    renameSession(id, label);
  });
  // Whatever is clicked in it, the menu is not somewhere to leave the keyboard.
  menu.addEventListener("mousedown", (down) => down.preventDefault());
  menu.addEventListener("contextmenu", (again) => again.preventDefault());

  document.body.append(menu);
  // At the pointer, moved in from the window's edges where it would not fit.
  const box = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(event.clientX, window.innerWidth - box.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(event.clientY, window.innerHeight - box.height - 4))}px`;
}

/** A terminal's label, along the top of its place in a split: its colour as a
 *  line, and its name hanging from it in the corner. Only drawn where a session shows more
 *  than one terminal. A terminal with neither shows a handle while the pointer
 *  is over it, as the way to give it one. */
function paneTag(host: string, id: string): HTMLElement {
  const tag = el("div", "tag");
  tag.dataset.id = id;
  const name = el("span", "name");
  tag.append(name);
  name.addEventListener("mousedown", (event) => {
    // Keep the keyboard in the terminal, unless the name is being typed.
    if (!editing(name)) event.preventDefault();
    else markFocus(host, id);
  });
  name.addEventListener("click", (event) => {
    // The handle of a terminal with no name or colour opens the menu outright.
    if (tag.classList.contains("bare")) sessionMenu(event, id, name);
  });
  name.addEventListener("dblclick", () => renameSession(id, name));
  name.addEventListener("contextmenu", (event) => sessionMenu(event, id, name));
  updateTag(tag);
  return tag;
}

function updateTag(tag: HTMLElement) {
  const session = sessions.find((s) => s.id === tag.dataset.id);
  const name = tag.firstElementChild as HTMLElement;
  paint(tag, session);
  tag.classList.toggle("bare", !session?.name && !tag.dataset.color);
  if (!editing(name)) setText(name, session?.name ?? "⋯");
  const title = session?.name ? "Double-click to rename, right-click to colour" : "Right-click to name or colour this terminal";
  if (name.title !== title) name.title = title;
}

/** Brings the labels of the terminals on screen in line with the session
 *  list. They are made with the view, which is only rebuilt when its
 *  arrangement changes. */
function updateTags() {
  for (const tag of terminals.querySelectorAll<HTMLElement>(".tag")) updateTag(tag);
}

/** One header per project, made once and reused. */
const headers = new Map<string, { item: HTMLElement; name: HTMLElement; count: HTMLElement }>();

interface Changes {
  root: string;
  branch: string | null;
  target: { root: string; name: string; ahead: number } | null;
  commits: { id: string; subject: string }[];
  more_commits: number;
  files: { path: string; status: "added" | "modified" | "deleted" | "untracked"; added: number | null; removed: number | null }[];
  uncommitted: number;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Shows what a session changed in its checkout, file by file. A worker in a
 *  worktree of its own can be merged into where it came from, or thrown away. */
async function showChanges(id: string) {
  const session = sessions.find((s) => s.id === id);
  if (!session) return;
  const dir = session.cwd;
  document.getElementById("changes")?.remove();
  const dialog = document.createElement("dialog");
  dialog.id = "changes";
  const title = el("h2", "");
  const summary = el("p", "summary");
  const notice = el("p", "notice");
  const commits = el("ul", "commits");
  const files = el("ul", "files");
  const diff = el("div", "diff");
  const body = el("div", "body");
  body.append(files, diff);
  const actions = el("div", "actions");
  const refresh = el("button", "");
  const discard = el("button", "discard");
  const merge = el("button", "primary");
  const done = el("button", "");
  for (const button of [refresh, discard, merge, done]) button.type = "button";
  refresh.textContent = "Refresh";
  done.textContent = "Close";
  actions.append(refresh, el("span", "gap"), discard, merge, done);
  dialog.append(title, summary, commits, notice, body, actions);

  title.textContent = `Changes · ${sessionName(session)}`;
  let shown: string | null = null;
  let current: Changes | null = null;
  let merged = false;
  /** Nothing would be lost by removing the worktree: its work is merged. */
  let safe = false;

  const say = (text: string, kind: "" | "error" | "ok" = "") => {
    notice.textContent = text;
    notice.dataset.kind = kind;
  };

  const showDiff = async (path: string) => {
    shown = path;
    for (const item of files.children) item.classList.toggle("selected", (item as HTMLElement).dataset.path === path);
    let text: string;
    try {
      text = await invoke<string>("changes_diff", { dir, path });
    } catch (err) {
      text = String(err);
    }
    if (shown !== path) return;
    const lines = text.replace(/\n$/, "").split("\n");
    // The header git prints names the file four times over; the list already does.
    const start = lines.findIndex((l) => l.startsWith("@@"));
    const nodes = (start < 0 ? lines : lines.slice(start)).map((l) => {
      const node = el("div", "line");
      node.dataset.kind = l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "";
      node.textContent = l === "" ? " " : l;
      return node;
    });
    if (start < 0 && text.includes("Binary files")) nodes.splice(0, nodes.length, Object.assign(el("div", "line"), { textContent: "A binary file." }));
    diff.replaceChildren(...nodes);
    diff.scrollTop = 0;
  };

  const load = async () => {
    try {
      current = await invoke<Changes>("changes_read", { dir });
    } catch (err) {
      current = null;
      summary.textContent = "";
      commits.replaceChildren();
      files.replaceChildren();
      diff.replaceChildren();
      discard.hidden = merge.hidden = true;
      say(String(err), "error");
      return;
    }
    const c = current;
    const where = c.target
      ? `${c.branch ?? "no branch"} → ${c.target.name}`
      : `${c.branch ?? "no branch"}, since its last commit`;
    const parts = [where, count(c.files.length, "file", "files")];
    if (c.target) parts.push(count(c.commits.length + c.more_commits, "commit", "commits"));
    if (c.uncommitted > 0) parts.push(`${c.uncommitted} not committed`);
    if (c.target && c.target.ahead > 0) parts.push(`${c.target.name} has ${count(c.target.ahead, "commit", "commits")} it does not`);
    summary.textContent = parts.join(" · ");
    summary.title = tilde(c.root);

    commits.replaceChildren(
      ...c.commits.map((commit) => {
        const item = el("li", "");
        const hash = el("span", "id");
        hash.textContent = commit.id;
        item.append(hash, commit.subject);
        return item;
      }),
    );
    if (c.more_commits > 0) commits.append(Object.assign(el("li", "more"), { textContent: `… and ${c.more_commits} earlier` }));

    files.replaceChildren(
      ...c.files.map((file) => {
        const item = el("li", "");
        item.dataset.path = file.path;
        item.dataset.status = file.status;
        const name = el("span", "path");
        name.textContent = file.path;
        name.title = file.path;
        const added = el("span", "added");
        const removed = el("span", "removed");
        added.textContent = file.added === null ? "bin" : file.added > 0 ? `+${file.added}` : "";
        removed.textContent = file.removed ? `−${file.removed}` : "";
        item.title = `${file.path}\n${file.status}`;
        item.append(name, added, removed);
        item.addEventListener("click", () => void showDiff(file.path));
        return item;
      }),
    );
    if (c.files.length === 0) {
      diff.replaceChildren(Object.assign(el("div", "line"), { textContent: "Nothing has changed." }));
      shown = null;
    } else {
      await showDiff(c.files.some((f) => f.path === shown) ? shown! : c.files[0].path);
    }

    // Only a worktree of its own has somewhere to merge to, and can be removed.
    discard.hidden = merge.hidden = !c.target;
    discard.classList.remove("confirm");
    const nothing = c.commits.length + c.more_commits === 0;
    safe = merged && nothing && c.uncommitted === 0;
    if (safe) {
      merge.hidden = true;
      discard.textContent = "Remove worker and worktree";
      discard.title = "Its work is merged: close the session and remove its folder and branch";
    } else {
      merge.textContent = c.target ? `Merge into ${c.target.name}` : "Merge";
      merge.disabled = nothing || c.uncommitted > 0;
      merge.title = nothing
        ? "No commits to merge"
        : c.uncommitted > 0
          ? "Only commits are merged: have the work committed first"
          : `Merge ${c.branch} into ${c.target?.name} in ${tilde(c.target?.root ?? "")}`;
      discard.textContent = "Discard…";
      discard.title = "Close the session and delete its worktree and branch";
    }
  };

  merge.addEventListener("click", () => {
    merge.disabled = true;
    say("Merging…");
    invoke<string>("changes_merge", { dir }).then(
      (result) => {
        merged = true;
        say(`Merged into ${current?.target?.name}. ${result}`, "ok");
        void load();
      },
      (err) => {
        say(String(err), "error");
        void load();
      },
    );
  });

  discard.addEventListener("click", () => {
    // Throwing work away takes a second click that says what goes.
    if (!safe && !discard.classList.contains("confirm")) {
      discard.classList.add("confirm");
      const c = current;
      const lost = [
        c && c.commits.length + c.more_commits > 0 ? count(c.commits.length + c.more_commits, "commit", "commits") : "",
        c && c.uncommitted > 0 ? `${c.uncommitted} uncommitted` : "",
      ].filter(Boolean);
      discard.textContent = lost.length > 0 ? `Delete ${lost.join(" and ")}?` : "Delete the worktree?";
      return;
    }
    const force = !safe;
    void (async () => {
      try {
        // The session first: its shell is standing in the folder that goes.
        const extra = sessions.filter((x) => x.pane_of === id);
        for (const x of [...extra, ...sessions.filter((x) => x.id === id)]) await invoke("close_session", { session: x.id });
        await invoke("worktree_remove", { dir, force });
        close();
      } catch (err) {
        say(String(err), "error");
        discard.classList.remove("confirm");
        discard.textContent = "Discard…";
      }
    })();
  });

  const close = () => {
    dialog.close();
    dialog.remove();
    focusActive();
  };
  refresh.addEventListener("click", () => {
    say("");
    void load();
  });
  done.addEventListener("click", close);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  // Keep the app's shortcuts and the terminal out of it.
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  discard.addEventListener("mouseleave", () => {
    if (!discard.classList.contains("confirm")) return;
    discard.classList.remove("confirm");
    discard.textContent = "Discard…";
  });

  document.body.append(dialog);
  dialog.showModal();
  await load();
}

/** Shows the lessons kept for a project's workers, to edit, add to or remove. */
async function editLessons(key: string) {
  let lessons: string[];
  try {
    lessons = await invoke<string[]>("lessons_read", { project: key });
  } catch (err) {
    complain(err);
    return;
  }
  document.getElementById("lessons")?.remove();
  const dialog = document.createElement("dialog");
  dialog.id = "lessons";
  const title = el("h2", "");
  title.textContent = `Lessons · ${projectName(key)}`;
  const about = el("p", "about");
  about.textContent =
    "What earlier workers got wrong or were missing. Each new worker in this project is given the most recent ones. Kept in .paddock/lessons.md.";
  const list = el("ul", "");
  const none = el("p", "none");
  none.textContent = "No lessons yet. The coordinator adds them as workers finish.";
  const error = el("p", "error");
  const add = el("button", "add");
  const cancel = el("button", "");
  const save = el("button", "primary");
  for (const button of [add, cancel, save]) button.type = "button";
  add.textContent = "Add a lesson";
  cancel.textContent = "Cancel";
  save.textContent = "Save";
  const actions = el("div", "actions");
  actions.append(add, el("span", "gap"), cancel, save);

  const line = (text: string) => {
    const item = el("li", "");
    const field = document.createElement("textarea");
    field.rows = 2;
    field.spellcheck = false;
    field.value = text;
    const remove = el("button", "remove");
    remove.type = "button";
    remove.textContent = "×";
    remove.title = "Remove this lesson";
    remove.addEventListener("click", () => {
      item.remove();
      none.hidden = list.children.length > 0;
    });
    item.append(field, remove);
    list.append(item);
    none.hidden = true;
    return field;
  };
  lessons.forEach(line);
  none.hidden = lessons.length > 0;

  const close = () => {
    dialog.close();
    dialog.remove();
    focusActive();
  };
  add.addEventListener("click", () => line("").focus());
  cancel.addEventListener("click", close);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  // Keep the app's shortcuts and the terminal out of it.
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  save.addEventListener("click", () => {
    const kept = [...list.querySelectorAll("textarea")]
      .map((field) => field.value.replace(/\s+/g, " ").trim())
      .filter((text) => text !== "");
    invoke("lessons_write", { project: key, lessons: kept }).then(close, (err) => {
      error.textContent = String(err);
    });
  });
  dialog.append(title, about, list, none, error, actions);
  document.body.append(dialog);
  dialog.showModal();
}

function projectHeader(key: string) {
  let header = headers.get(key);
  if (!header) {
    const item = el("li", "project");
    const name = el("span", "name");
    const count = el("span", "count");
    const rename = el("button", "rename");
    rename.type = "button";
    rename.textContent = "✎";
    rename.title = "Rename this project";
    item.append(el("span", "chevron"), name, rename, count);
    // Lessons belong to a repository, so "Other" has none.
    if (key !== "") {
      const lessons = el("button", "lessons");
      lessons.type = "button";
      lessons.textContent = "≡";
      lessons.title = "Lessons for this project's workers";
      rename.after(lessons);
      lessons.addEventListener("click", (event) => {
        event.stopPropagation();
        void editLessons(key);
      });
    }
    rename.addEventListener("click", (event) => {
      event.stopPropagation();
      renameProject(key, name);
    });
    name.addEventListener("dblclick", () => renameProject(key, name));
    item.addEventListener("click", () => {
      // Not while its name is being typed.
      if (item.querySelector("input")) return;
      if (!collapsed.delete(key)) collapsed.add(key);
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
      render();
    });
    header = { item, name, count };
    headers.set(key, header);
  }
  return header;
}

/** The sidebar's rows in order: each project's header, then its sessions
 *  unless it is collapsed. No headers while nothing is in a repository. */
function grouped(top: SessionInfo[]): HTMLElement[] {
  const shown = groups
    .map((g) => ({ key: g.key, rows: top.filter((s) => groupOf.get(s.id) === g.key) }))
    .filter((g) => g.rows.length > 0);
  for (const key of [...headers.keys()]) {
    if (!shown.some((g) => g.key === key)) headers.delete(key);
  }
  const items = (g: { rows: SessionInfo[] }) => g.rows.map((s) => rows.get(s.id)!.item);
  if (shown.every((g) => g.key === "")) return shown.flatMap(items);
  return shown.flatMap((g) => {
    const header = projectHeader(g.key);
    const folded = collapsed.has(g.key);
    header.item.classList.toggle("collapsed", folded);
    header.item.title = g.key === "" ? "Sessions outside any git repository" : tilde(g.key);
    if (!header.name.querySelector("input")) setText(header.name, projectName(g.key));
    setText(header.count, String(g.rows.length));
    // A folded project still says when something inside wants you.
    const marks = g.rows.map((s) => rows.get(s.id)!.item.dataset.attention);
    header.item.dataset.attention = !folded
      ? ""
      : marks.includes("asking")
        ? "asking"
        : marks.includes("unread")
          ? "unread"
          : "";
    return folded ? [header.item] : [header.item, ...items(g)];
  });
}

function render() {
  const top = tops();
  for (const [id, row] of [...rows]) {
    if (!top.some((s) => s.id === id)) {
      row.item.remove();
      rows.delete(id);
    }
  }
  for (const s of top) {
    let row = rows.get(s.id);
    if (!row) {
      row = createRow(s);
      rows.set(s.id, row);
    }
    row.info = s;
    const described = describe(s);
    const { title, state } = described;
    const extra = sessions.filter((x) => x.pane_of === s.id).length;
    const sub = extra > 0 ? `${described.sub} · ${extra + 1} terminals` : described.sub;
    row.item.classList.toggle("active", s.id === activeId);
    // A question outranks a finished turn; either may come from an extra terminal.
    const members = [s, ...sessions.filter((x) => x.pane_of === s.id)];
    row.item.dataset.attention = members.some((m) => attention(m)?.kind === "approval")
      ? "asking"
      : members.some((m) => unread.has(m.id))
        ? "unread"
        : "";
    row.item.style.marginLeft = `${(depths.get(s.id) ?? 0) * 14}px`;
    row.marker.dataset.state = state;
    if (!editing(row.title)) setText(row.title, title);
    paint(row.item, s);
    row.changes.hidden = !s.branch;
    setText(row.sub, sub);
    row.sub.title = `${s.cwd}\n${sub}`;
    const usage = modelLine(s.running && s.claude ? s.claude : {});
    setText(row.meta, usage.text);
    row.meta.hidden = usage.text === "";
    // Amber from 70% full, red from 90%: time to think about compacting.
    const level = usage.fill === null || usage.fill < 0.7 ? "ok" : usage.fill < 0.9 ? "high" : "full";
    row.meta.dataset.level = level;
    // The same reading as a line along the bottom of the card.
    row.gauge.hidden = usage.fill === null || !settings.contextLine;
    row.gauge.dataset.level = level;
    const width = `${((usage.fill ?? 0) * 100).toFixed(1)}%`;
    if (row.gaugeFill.style.width !== width) row.gaugeFill.style.width = width;
    row.gauge.title = usage.fill === null ? "" : `Context ${Math.round(usage.fill * 100)}% used`;
    updateTerms(row);
    updateAgents(row);
  }
  arrange(list, grouped(top));
  updateTags();
  empty.hidden = !connected || top.length > 0;
  renderFeedHeader();
  renderStatus();
}

function renderStatus() {
  const shown = activeId ? focusedPane(activeId) : null;
  const pane = shown ? panes.get(shown) : undefined;
  const info = sessions.find((s) => s.id === shown);
  let state = "connecting";
  let text = lastError;
  if (outdated) {
    state = "outdated";
    text = outdated;
  } else if (connected && pane?.state === "attached") {
    state = "attached";
    text = complaint || linkHint || (info ? `${info.id} · pid ${info.pid ?? "?"}` : "");
  } else if (connected && !pane) {
    state = "idle";
  }
  if (!outdated && state !== "attached" && complaint) text = complaint;
  dot.dataset.state = state;
  stateLabel.textContent = state;
  detail.textContent = text;
}

// --- Sessions waiting on the user ---------------------------------------------

type Attention = { kind: "approval" | "turn"; text: string };

/** Why a session is waiting on the user, if it is: Claude Code is blocked on a
 *  prompt, or it has finished its turn. */
function attention(s: SessionInfo): Attention | null {
  if (s.running && s.asking) return { kind: "approval", text: s.asking };
  if (!s.running || !s.claude) return null;
  if (s.claude.waiting) return { kind: "approval", text: s.claude.waiting };
  if (s.claude.status === "idle") return { kind: "turn", text: "Finished, waiting for you" };
  return null;
}

const waitingChip = document.getElementById("waiting") as HTMLButtonElement;
/** What each session looked like on the previous update, to spot changes. */
const seen = new Map<string, { kind: Attention["kind"] | null; status: string | null }>();

function sessionName(s: SessionInfo): string {
  return s.name ?? s.claude?.name ?? tilde(s.cwd).split("/").filter(Boolean).pop() ?? s.id;
}

async function notify(title: string, body: string) {
  try {
    if (!(await isPermissionGranted()) && (await requestPermission()) !== "granted") return;
    sendNotification({ title, body });
  } catch {
    // Notifications are a convenience; the sidebar shows the same thing.
  }
}

/** Sessions that finished a turn the user has not looked at yet. */
const unread = new Set<string>();
/** Subagents that finished and whose feed has not been opened, as `conversation:agent`. */
const unreadAgents = new Set<string>();
const agentSeen = new Map<string, AgentInfo["status"]>();

/** Notifies about sessions that just started waiting, and updates the counters. */
function trackAttention(next: SessionInfo[]) {
  for (const s of next) {
    const need = attention(s);
    const before = seen.get(s.id);
    seen.set(s.id, { kind: need?.kind ?? null, status: s.claude?.status ?? null });
    const watching = document.hasFocus() && (s.pane_of ?? s.id) === activeId;
    if (need?.kind !== "turn") unread.delete(s.id);
    else if (before?.status === "busy" && !watching) unread.add(s.id);
    for (const agent of s.claude?.agents ?? []) {
      const key = `${s.claude!.session_id}:${agent.id}`;
      const was = agentSeen.get(key);
      agentSeen.set(key, agent.status);
      if (agent.status === "running") unreadAgents.delete(key);
      else if (was === "running" && !isFollowed(s.id, agent.id)) unreadAgents.add(key);
    }
    // Nothing on first sight: at startup every idle session would fire at once.
    if (!need || !before || before.kind === need.kind) continue;
    // A turn only "finishes" if it was seen running.
    if (need.kind === "turn" && before.status !== "busy") continue;
    if (document.hasFocus() && (s.pane_of ?? s.id) === activeId) continue;
    if (!(need.kind === "turn" ? settings.notifyFinished : settings.notifyAsking)) continue;
    void notify(sessionName(s), need.text);
  }
  for (const id of [...seen.keys()]) {
    if (!next.some((s) => s.id === id)) seen.delete(id);
  }
  const count = next.filter((s) => attention(s)).length;
  waitingChip.hidden = count === 0;
  setText(waitingChip, `${count} waiting`);
  // Only prompts badge the dock icon; an idle session is not urgent.
  const blocked = next.filter((s) => attention(s)?.kind === "approval").length;
  getCurrentWindow().setBadgeCount(blocked > 0 ? blocked : undefined).catch(() => {});
}

/** Activates the next waiting session after the current one, prompts first. */
function jumpToWaiting() {
  const start = sessions.findIndex((s) => s.id === activeId);
  const order = [...sessions.slice(start + 1), ...sessions.slice(0, start + 1)];
  const target =
    order.find((s) => attention(s)?.kind === "approval") ?? order.find((s) => attention(s));
  if (target) activate(target.id);
}

waitingChip.addEventListener("click", jumpToWaiting);

// --- Subagent feed -----------------------------------------------------------

const feedPane = document.getElementById("feed")!;
const feedBody = document.getElementById("feed-body")!;
const feedDot = document.getElementById("feed-dot")!;
const feedTitle = document.getElementById("feed-title")!;
const feedSub = document.getElementById("feed-sub")!;

/** The subagent whose transcript is open, with its details as last seen. */
let followed: { session: string; agent: string; info: AgentInfo | null } | null = null;
/** Bumped on every open and close so a stale stream is ignored. */
let feedGen = 0;
/** Tool entries waiting for their result, by tool-use id. */
const pendingTools = new Map<string, HTMLDetailsElement>();

function isFollowed(session: string, agent: string): boolean {
  return followed?.session === session && followed.agent === agent;
}

function openFeed(session: string, agent: string) {
  const gen = ++feedGen;
  followed = { session, agent, info: followed && isFollowed(session, agent) ? followed.info : null };
  const conversation = sessions.find((s) => s.id === session)?.claude?.session_id;
  unreadAgents.delete(`${conversation}:${agent}`);
  feedPane.hidden = false;
  feedBody.replaceChildren();
  pendingTools.clear();
  render();

  const onEvent = new Channel<UiEvent>();
  onEvent.onmessage = (event) => {
    if (gen !== feedGen) return;
    if (event.type === "feed") {
      appendFeed(event.entries, event.reset);
    } else if (event.type === "error") {
      feedBody.replaceChildren(note(event.message));
    }
  };
  invoke("follow", { session, agent, onEvent }).catch((err) => {
    if (gen === feedGen) feedBody.replaceChildren(note(String(err)));
  });
}

function closeFeed() {
  if (!followed) return;
  feedGen++;
  followed = null;
  feedPane.hidden = true;
  void invoke("unfollow");
  render();
  focusActive();
}

function note(text: string): HTMLElement {
  const node = el("div", "entry note");
  node.textContent = text;
  return node;
}

function clock(time: string | null): string {
  if (!time) return "";
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour12: false });
}

function appendFeed(entries: FeedEntry[], reset: boolean) {
  // Keep following the bottom only if the reader has not scrolled away from it.
  const pinned = feedBody.scrollHeight - feedBody.scrollTop - feedBody.clientHeight < 40;
  if (reset) {
    feedBody.replaceChildren();
    pendingTools.clear();
  }
  for (const entry of entries) {
    if (entry.kind === "result") {
      const tool = pendingTools.get(entry.id);
      if (!tool) continue;
      pendingTools.delete(entry.id);
      tool.classList.remove("pending");
      tool.classList.toggle("failed", entry.error);
      const output = el("pre", "output");
      output.textContent = entry.text || "(no output)";
      tool.append(output);
    } else if (entry.kind === "tool") {
      const tool = el("details", "entry tool pending");
      const summary = el("summary", "");
      const label = el("span", "label");
      label.textContent = entry.summary;
      const time = el("span", "time");
      time.textContent = clock(entry.time);
      summary.append(label, time);
      const input = el("pre", "input");
      input.textContent = entry.input;
      tool.append(summary, input);
      pendingTools.set(entry.id, tool);
      feedBody.append(tool);
    } else {
      const node = el("div", `entry ${entry.kind}`);
      if (entry.kind === "prompt") {
        const label = el("div", "label");
        label.textContent = "Task";
        node.append(label);
      }
      const body = el("div", "body");
      body.textContent = entry.text;
      node.append(body);
      feedBody.append(node);
    }
  }
  if (reset && entries.length === 0) feedBody.append(note("Nothing in the transcript yet."));
  if (pinned || reset) feedBody.scrollTop = feedBody.scrollHeight;
}

function renderFeedHeader() {
  if (!followed) return;
  const session = sessions.find((s) => s.id === followed!.session);
  const live = session?.claude?.agents.find((a) => a.id === followed!.agent);
  // Once Claude Code exits the agent leaves the list; keep showing what it was.
  if (live) followed.info = live;
  const info = followed.info;
  const type = info?.agent_type ?? "agent";
  const status = live ? live.status : "ended";
  feedDot.dataset.state = status === "running" ? "busy" : status;
  setText(feedTitle, info?.description ?? type);
  // No coordinator to relay through once Claude Code has left the session.
  feedInput.disabled = !live;
  (document.getElementById("feed-send") as HTMLButtonElement).disabled = !live;
  const usage = info ? modelLine(info).text : "";
  setText(
    feedSub,
    [type, status, info ? `${info.tools} tool calls` : "", usage].filter(Boolean).join(" · "),
  );
}

document.getElementById("feed-close")!.addEventListener("click", closeFeed);

const feedForm = document.getElementById("feed-form") as HTMLFormElement;
const feedInput = document.getElementById("feed-input") as HTMLTextAreaElement;

/** Subagents live inside the coordinator, so a message for one is typed into
 *  the coordinator's terminal as a request to pass it on. */
function sendToAgent() {
  const text = feedInput.value.trim();
  if (!text || !followed) return;
  const label = followed.info?.description ? ` "${followed.info.description}"` : "";
  const prompt =
    `Message from me for your subagent${label} (agent id ${followed.agent}). ` +
    `Pass it on to that agent with SendMessage, word for word, then carry on:\n\n${text}`;
  invoke("send_input", { session: followed.session, text: prompt })
    .then(() => {
      feedInput.value = "";
      feedBody.append(note(`Sent through the coordinator: ${text}`));
      feedBody.scrollTop = feedBody.scrollHeight;
    })
    .catch((err) => feedBody.append(note(String(err))));
}

feedForm.addEventListener("submit", (event) => {
  event.preventDefault();
  sendToAgent();
});
feedInput.addEventListener("keydown", (event) => {
  // Enter sends, Shift+Enter makes a new line.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendToAgent();
  }
});

document.getElementById("new")!.addEventListener("click", newSession);
document.getElementById("new-empty")!.addEventListener("click", newSession);

const isMac = navigator.platform.startsWith("Mac");

/** Shortcuts use ⌘ on macOS. Elsewhere Ctrl belongs to the terminal, so they
 *  take Ctrl+Shift, as terminal apps there do. */
function shortcut(event: KeyboardEvent): boolean {
  return isMac
    ? event.metaKey && !event.ctrlKey && !event.altKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
}

/** The side a key press asks to move the focused terminal to: ⌥⌘ with an
 *  arrow on macOS, Ctrl+Alt+Shift with an arrow elsewhere. */
function moveKey(event: KeyboardEvent): Side | null {
  const held = isMac
    ? event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey;
  if (!held) return null;
  const sides: Record<string, Side> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "top", ArrowDown: "bottom" };
  return sides[event.code] ?? null;
}

// Captured before the terminal sees the key. Matched by physical key, since
// Shift changes the character a key produces.
window.addEventListener(
  "keydown",
  (event) => {
    // Esc closes the feed only when focus is in it; the terminal needs its own Esc.
    if (event.key === "Escape" && followed && feedPane.contains(document.activeElement)) {
      event.preventDefault();
      closeFeed();
      return;
    }
    const side = moveKey(event);
    if (side) {
      event.preventDefault();
      event.stopPropagation();
      moveFocused(side);
      return;
    }
    if (!shortcut(event)) return;
    const code = event.code;
    let handled = true;
    if (code === "Equal" || code === "NumpadAdd") zoom(1);
    else if (code === "Minus" || code === "NumpadSubtract") zoom(-1);
    else if (code === "Digit0") zoom(0);
    else if (code === "KeyJ") jumpToWaiting();
    // With Shift on macOS; elsewhere Shift is already part of the shortcut.
    else if (code === "Enter" && (event.shiftKey || !isMac)) toggleZoom();
    else if (code === "Enter") handled = false;
    else if (code === "KeyT") newSession();
    // Split right, or down with Shift on macOS and Alt elsewhere.
    else if (code === "KeyD") split((isMac ? event.shiftKey : event.altKey) ? "col" : "row");
    else if (/^Digit[1-9]$/.test(code)) {
      const target = tops()[Number(code.slice(5)) - 1];
      if (target) activate(target.id);
    } else handled = false;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  },
  true,
);

if (!isMac) {
  // Tooltips name the macOS keys; say the right ones here.
  for (const node of document.querySelectorAll<HTMLElement>("[title]")) {
    node.title = node.title.replace("⌘", "Ctrl+Shift+");
  }
}

homeDir()
  .then((dir) => {
    home = dir.replace(/\/$/, "");
    render();
  })
  .catch(() => {});
void watch();

// --- Setup note: the skill or the background service needs attention ----------

interface Setup {
  daemon_stale: boolean;
  skill: "current" | "outdated" | "missing";
  hook: "current" | "outdated" | "missing";
}

const setupNote = document.getElementById("setup-note") as HTMLButtonElement;
setupNote.addEventListener("click", () => void invoke("show_settings", { pane: "setup" }));

async function checkSetup() {
  const setup = await invoke<Setup>("setup_status").catch(() => null);
  const notes: string[] = [];
  if (setup?.skill === "missing") notes.push("Workers skill not installed");
  if (setup?.skill === "outdated") notes.push("Workers skill differs from this app's");
  if (setup?.hook === "missing") notes.push("Hook not set up");
  if (setup?.hook === "outdated") notes.push("Hook differs from this app's");
  if (setup?.daemon_stale) notes.push("Background service needs a restart");
  setupNote.hidden = notes.length === 0;
  setupNote.textContent = notes.length > 1 ? `${notes.length} setup items` : (notes[0] ?? "");
  setupNote.title = [...notes, "Click to open Settings > Setup"].join("\n");
}
void listen("setup", () => void checkSetup());
window.addEventListener("focus", () => void checkSetup());
void checkSetup();
