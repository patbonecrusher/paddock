//! The Settings window. Every change is saved, and applied, at once.
import "./settings.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { DEFAULTS, loadSettings, normalize, onSettings, saveSettings, type Settings } from "./settings";
import { SYSTEM, THEMES, applyTheme, onSystemAppearance, resolveTheme, type Theme } from "./themes";

const texts = ["fontFamily"] as const;
const numbers = ["fontSize", "scrollback"] as const;
const checks = ["cursorBlink", "notifyAsking", "notifyFinished", "contextLine"] as const;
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

gallery.addEventListener("change", (event) => {
  const picked = event.target as HTMLInputElement;
  if (!picked.checked) return;
  current = { ...current, theme: picked.value };
  applyTheme(current.theme);
  void saveSettings(current);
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
  document.getElementById("themes")!.hidden = id !== "themes";
  form.hidden = id === "themes";
  if (id === "themes") showTheme(current.theme, true);
  sessionStorage.setItem("pane", id);
}
for (const tab of tabs) tab.addEventListener("click", () => openPane(tab.dataset.pane!));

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
