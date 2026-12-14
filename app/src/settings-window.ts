//! The Settings window. Every change is saved, and applied, at once.
import "./settings.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { DEFAULTS, loadSettings, normalize, onSettings, saveSettings, type Settings } from "./settings";
import { SYSTEM, THEMES, applyTheme, onSystemAppearance } from "./themes";

const texts = ["theme", "fontFamily"] as const;
const numbers = ["fontSize", "scrollback"] as const;
const checks = ["cursorBlink", "notifyAsking", "notifyFinished", "contextLine"] as const;
const input = (id: string) => document.getElementById(id) as HTMLInputElement;

let current: Settings = { ...DEFAULTS };

const themes = document.getElementById("theme") as unknown as HTMLSelectElement;
for (const [id, name] of [[SYSTEM, "Match System"], ...THEMES.map((t) => [t.id, t.name])]) {
  themes.add(new Option(name, id));
}

/** Shows `settings` in the form, leaving alone the field being typed in. */
function show(settings: Settings) {
  current = settings;
  applyTheme(settings.theme);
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

const form = document.getElementById("settings") as HTMLFormElement;
form.addEventListener("input", () => {
  current = read();
  applyTheme(current.theme);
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
void loadSettings().then((saved) => show(saved ?? { ...DEFAULTS }));
