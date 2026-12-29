//! The Settings window. Every change is saved, and applied, at once.
import "./settings.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { DEFAULTS, loadSettings, normalize, onSettings, saveSettings, type Settings } from "./settings";
import { SYSTEM, THEMES, applyTheme, onSystemAppearance, resolveTheme, type Theme } from "./themes";

const texts = ["fontFamily"] as const;
const numbers = ["fontSize", "scrollback", "uiFontSize"] as const;
const checks = ["cursorBlink", "notifyAsking", "notifyFinished", "contextLine", "groupAgents"] as const;
const input = (id: string) => document.getElementById(id) as HTMLInputElement;

let current: Settings = { ...DEFAULTS };
const form = document.getElementById("settings") as HTMLFormElement;

// ---- themes: a gallery of small previews; picking one applies it at once ----

const gallery = document.getElementById("gallery")!;
const cards = new Map<string, { card: HTMLLabelElement; radio: HTMLInputElement; theme?: Theme }>();

function span(cls: string, text = "", color?: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = cls;
  el.textContent = text;
  if (color) el.style.color = color;
  return el;
}

/** A few lines of a terminal, in the theme's colours. */
function shot(theme: Theme): HTMLSpanElement {
  const t = theme.term;
  const el = span("shot");
  el.style.background = theme.ui.bg;
  el.style.color = t.foreground ?? theme.ui.text;
  const line = (...parts: HTMLSpanElement[]) => {
    const row = span("line");
    row.append(...parts);
    el.append(row);
  };
  line(span("", "~/code ", t.blue), span("", "main ", t.magenta), span("", "$ ", t.green), span("", "make test"));
  line(span("", "ok ", t.green), span("", "12 passed, "), span("", "1 warning", t.yellow));
  line(span("", "error: ", t.red), span("", "see "), span("", "build.log", t.cyan));
  const dots = span("dots");
  for (const c of [t.red, t.green, t.yellow, t.blue, t.magenta, t.cyan, t.brightBlack, t.brightWhite]) {
    const dot = span("dot");
    dot.style.background = c ?? theme.ui.text;
    dots.append(dot);
  }
  el.append(dots);
  return el;
}

function addCard(id: string, name: string, preview: HTMLElement, theme?: Theme) {
  const card = document.createElement("label");
  card.className = "card";
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "theme";
  radio.value = id;
  card.append(radio, preview, span("name", name));
  card.title = name;
  gallery.append(card);
  cards.set(id, { card, radio, theme });
}

{
  // "Match System" shows both of the themes it switches between.
  const both = span("shot both");
  both.append(shot(resolveTheme("paddock-light")), shot(resolveTheme("paddock-dark")));
  addCard(SYSTEM, "Match System", both);
  for (const theme of THEMES) addCard(theme.id, theme.name, shot(theme), theme);
}

const filter = input("filter");
const kinds = [...document.querySelectorAll<HTMLButtonElement>("#kind button")];
let kind = "all";

function applyFilter() {
  const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const [, { card, theme }] of cards) {
    const name = card.title.toLowerCase();
    const fits =
      words.every((w) => name.includes(w)) && (kind === "all" || !theme || theme.dark === (kind === "dark"));
    card.hidden = !fits;
    if (fits) shown++;
  }
  document.getElementById("none")!.hidden = shown > 0;
}
filter.addEventListener("input", applyFilter);
for (const button of kinds) {
  button.addEventListener("click", () => {
    kind = button.dataset.kind!;
    for (const b of kinds) b.setAttribute("aria-pressed", String(b === button));
    applyFilter();
  });
}

function pick(id: string) {
  current = { ...current, theme: id };
  applyTheme(id);
  void saveSettings(current);
}
gallery.addEventListener("change", (event) => {
  const picked = event.target as HTMLInputElement;
  if (picked.checked) pick(picked.value);
});

/** Cards per row of the gallery. */
const COLUMNS = 3;
// The arrow keys walk the themes, wherever the focus is, instead of scrolling the list.
window.addEventListener("keydown", (event) => {
  if (document.getElementById("themes")!.hidden || event.metaKey || event.ctrlKey || event.altKey) return;
  const sideways = event.key === "ArrowLeft" || event.key === "ArrowRight";
  if (!sideways && event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  // In the search field, left and right still move the caret.
  if (sideways && document.activeElement === filter) return;
  event.preventDefault();
  const shown = [...cards.values()].filter((entry) => !entry.card.hidden);
  if (shown.length === 0) return;
  const at = shown.findIndex((entry) => entry.radio.checked);
  const step = (sideways ? 1 : COLUMNS) * (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1);
  // With the theme in use filtered out, start from the first one shown.
  const to = at < 0 ? 0 : at + step;
  if (to < 0 || to >= shown.length) return;
  const next = shown[to];
  next.radio.checked = true;
  next.card.scrollIntoView({ block: "nearest" });
  pick(next.radio.value);
});

/** Marks the theme in use, bringing its card into view when the pane first shows it. */
function showTheme(id: string, reveal: boolean) {
  const entry = cards.get(id);
  if (!entry) return;
  entry.radio.checked = true;
  if (reveal) entry.card.scrollIntoView({ block: "center" });
}

// ---- tabs ----

const tabs = [...document.querySelectorAll<HTMLButtonElement>("#tabs button")];
function openPane(id: string) {
  for (const tab of tabs) tab.setAttribute("aria-selected", String(tab.dataset.pane === id));
  for (const pane of ["general", "themes", "setup"]) {
    (pane === "general" ? form : document.getElementById(pane)!).hidden = pane !== id;
  }
  if (id === "themes") showTheme(current.theme, true);
  if (id === "setup") void showSetup();
  sessionStorage.setItem("pane", id);
}
for (const tab of tabs) tab.addEventListener("click", () => openPane(tab.dataset.pane!));
// Another window asked for a pane, e.g. the main window's setup note.
void listen<string>("pane", (event) => openPane(event.payload));

// ---- setup: the skill, the hook and the background service ----

interface Setup {
  app: string;
  daemon: string | null;
  daemon_stale: boolean;
  skill: "current" | "outdated" | "missing";
  skill_path: string;
  hook: "current" | "outdated" | "missing";
}

const el = (id: string) => document.getElementById(id)!;
function state(id: string, text: string, good: boolean) {
  el(id).textContent = text;
  el(id).dataset.good = String(good);
}
function setupError(err: unknown) {
  el("setup-error").textContent = err ? String(err) : "";
  el("setup-error").hidden = !err;
}

async function showSetup() {
  const setup = await invoke<Setup>("setup_status");
  const skill = { current: "Installed", outdated: "Differs from the one in this app", missing: "Not installed" };
  state("skill-state", skill[setup.skill], setup.skill === "current");
  el("skill-install").hidden = setup.skill === "current";
  el("skill-install").textContent = setup.skill === "missing" ? "Install" : "Update";
  el("skill-path").textContent = setup.skill_path.replace(/^\/(Users|home)\/[^/]+/, "~");
  const hook = { current: "Set up", outdated: "Differs from the one in this app", missing: "Not set up" };
  state("hook-state", hook[setup.hook], setup.hook === "current");
  el("hook-install").hidden = setup.hook === "current";
  el("hook-install").textContent = setup.hook === "missing" ? "Install" : "Update";
  const version =
    setup.daemon === null ? "Not running" : setup.daemon === "" ? `Older than 0.1.11` : setup.daemon;
  const same = setup.daemon === setup.app;
  state(
    "daemon-state",
    same ? `${version}, the same as this app` : `${version} (this app is ${setup.app})`,
    !setup.daemon_stale && setup.daemon !== null,
  );
  el("daemon-state").title = setup.daemon_stale ? "Restart it to get everything this app shows." : "";
}

el("skill-install").addEventListener("click", () => {
  setupError(null);
  invoke("install_skill").catch(setupError);
});
el("hook-install").addEventListener("click", () => {
  setupError(null);
  invoke("install_hook").catch(setupError);
});
function askRestart(asking: boolean) {
  el("restart").hidden = asking;
  el("restart-ask").hidden = !asking;
}
el("restart").addEventListener("click", () => askRestart(true));
el("restart-no").addEventListener("click", () => askRestart(false));
el("restart-yes").addEventListener("click", () => {
  setupError(null);
  askRestart(false);
  (el("restart") as HTMLButtonElement).disabled = true;
  invoke("restart_daemon")
    .catch(setupError)
    .finally(() => {
      (el("restart") as HTMLButtonElement).disabled = false;
      void showSetup();
    });
});
void listen("setup", () => void showSetup());
window.addEventListener("focus", () => {
  if (!el("setup").hidden) void showSetup();
});

/** Shows `settings` in the form, leaving alone the field being typed in. */
function show(settings: Settings) {
  current = settings;
  applyTheme(settings.theme);
  showTheme(settings.theme, false);
  for (const id of [...texts, ...numbers]) {
    const field = input(id);
    if (document.activeElement !== field) field.value = String(settings[id]);
  }
  for (const id of checks) input(id).checked = settings[id];
}

function read(): Settings {
  const raw: Record<string, unknown> = { ...current };
  for (const id of texts) raw[id] = input(id).value;
  // An empty or half-typed number keeps the value in use.
  for (const id of numbers) if (input(id).value.trim() !== "") raw[id] = Number(input(id).value);
  for (const id of checks) raw[id] = input(id).checked;
  return normalize(raw);
}

form.addEventListener("input", () => {
  current = read();
  void saveSettings(current);
});
// Leaving a field shows what was actually kept, e.g. a size pulled into range.
form.addEventListener("change", () => show(current));
form.addEventListener("submit", (event) => event.preventDefault());
document.getElementById("reset")!.addEventListener("click", () => {
  // Names given to projects are not this window's to reset.
  show({ ...DEFAULTS, projectNames: current.projectNames });
  void saveSettings(current);
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") void getCurrentWindow().close();
});

onSystemAppearance(() => applyTheme(current.theme));
onSettings(show);
void loadSettings().then((saved) => {
  show(saved ?? { ...DEFAULTS });
  openPane(sessionStorage.getItem("pane") ?? (window as { __pane?: string }).__pane ?? "general");
});
