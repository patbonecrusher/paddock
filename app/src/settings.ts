//! Preferences shared by the main window and the Settings window. The app
//! process keeps them in a file and tells every window when they change.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { THEME_DEFAULT, THEME_IDS } from "./themes";

export interface Settings {
  /** A theme's id, or "system" to follow the system's light or dark appearance. */
  theme: string;
  /** Empty for the built-in font list. */
  fontFamily: string;
  /** Terminal text size in pixels. */
  fontSize: number;
  cursorBlink: boolean;
  /** Text size of everything but the terminals, in pixels: sidebar, status bar, dialogs. */
  uiFontSize: number;
  /** Lines of history each terminal keeps. */
  scrollback: number;
  /** Notify when a session asks a question or needs permission. */
  notifyAsking: boolean;
  /** Notify when a session finishes its turn. */
  notifyFinished: boolean;
  /** Show how full the context is as a line on each card. */
  contextLine: boolean;
  /** List a session's subagents under a heading per agent type once there are several. */
  groupAgents: boolean;
  /** Names given to sidebar projects, by repository folder ("" is Other). */
  projectNames: Record<string, string>;
}

export const FONT_SIZE_DEFAULT = 13;
/** The size the interface is drawn for; other sizes scale it. */
export const UI_FONT_SIZE_DEFAULT = 12;
// Nerd Font fallbacks cover the icon glyphs that prompt themes use.
export const FONT_FAMILY_DEFAULT =
  '"SF Mono", Menlo, "MesloLGS NF", "MesloLGL Nerd Font Mono", "Hack Nerd Font Mono", "Symbols Nerd Font Mono", monospace';

export const DEFAULTS: Settings = {
  theme: THEME_DEFAULT,
  fontFamily: "",
  fontSize: FONT_SIZE_DEFAULT,
  cursorBlink: true,
  uiFontSize: UI_FONT_SIZE_DEFAULT,
  scrollback: 10000,
  notifyAsking: true,
  notifyFinished: true,
  contextLine: true,
  groupAgents: true,
  projectNames: {},
};

const clamp = (n: unknown, low: number, high: number, fallback: number) => {
  const value = Number(n);
  return Number.isFinite(value) ? Math.max(low, Math.min(high, Math.round(value))) : fallback;
};

/** Fills in what is missing and repairs what is out of range. */
export function normalize(raw: unknown): Settings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Settings>;
  const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  return {
    theme: typeof r.theme === "string" && THEME_IDS.includes(r.theme) ? r.theme : DEFAULTS.theme,
    fontFamily: typeof r.fontFamily === "string" ? r.fontFamily.trim() : DEFAULTS.fontFamily,
    fontSize: clamp(r.fontSize, 8, 32, DEFAULTS.fontSize),
    cursorBlink: flag(r.cursorBlink, DEFAULTS.cursorBlink),
    uiFontSize: clamp(r.uiFontSize, 10, 20, DEFAULTS.uiFontSize),
    scrollback: clamp(r.scrollback, 100, 200000, DEFAULTS.scrollback),
    notifyAsking: flag(r.notifyAsking, DEFAULTS.notifyAsking),
    notifyFinished: flag(r.notifyFinished, DEFAULTS.notifyFinished),
    contextLine: flag(r.contextLine, DEFAULTS.contextLine),
    groupAgents: flag(r.groupAgents, DEFAULTS.groupAgents),
    projectNames: Object.fromEntries(
      Object.entries(r.projectNames && typeof r.projectNames === "object" ? r.projectNames : {}).filter(
        ([, name]) => typeof name === "string" && name.trim() !== "",
      ),
    ),
  };
}

/** The saved settings, or null when none have been saved yet. */
export async function loadSettings(): Promise<Settings | null> {
  const raw = await invoke<unknown>("get_settings");
  return raw === null ? null : normalize(raw);
}

export function saveSettings(settings: Settings): Promise<void> {
  return invoke("set_settings", { settings });
}

/** Calls back whenever any window saves the settings. */
export function onSettings(handler: (settings: Settings) => void) {
  void listen<unknown>("settings", (event) => handler(normalize(event.payload)));
}
