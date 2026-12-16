//! Colour themes: the window's own colours and the terminal's palette.
import type { ITheme } from "@xterm/xterm";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { PALETTES } from "./theme-palettes";

interface Ui {
  /** Terminal and main background. */
  bg: string;
  /** Sidebar, status bar, panels. */
  bar: string;
  hover: string;
  active: string;
  border: string;
  /** Outline of buttons and fields. */
  edge: string;
  text: string;
  /** Titles that must stand out. */
  strong: string;
  muted: string;
  ok: string;
  warn: string;
  bad: string;
  off: string;
  /** Accent: asking for you, focus, selection. */
  you: string;
}

export interface Theme {
  id: string;
  name: string;
  dark: boolean;
  ui: Ui;
  term: ITheme;
}

/** The 16 terminal colours, normal then bright: black red green yellow blue magenta cyan white. */
function ansi(colors: string[]): ITheme {
  const [black, red, green, yellow, blue, magenta, cyan, white] = colors;
  const [brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] =
    colors.slice(8);
  return {
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
  };
}

const BUILT_IN: Theme[] = [
  {
    id: "paddock-dark",
    name: "Paddock Dark",
    dark: true,
    ui: {
      bg: "#16181d", bar: "#1e2128", hover: "#262a33", active: "#2d323d", border: "#2a2e37", edge: "#3a3f4b",
      text: "#c9ced8", strong: "#ffffff", muted: "#7d8492",
      ok: "#4fb477", warn: "#d9a441", bad: "#d9605a", off: "#6b7180", you: "#5aa2f0",
    },
    term: { background: "#16181d", foreground: "#c9ced8", cursor: "#c9ced8", selectionBackground: "#3b4a63" },
  },
  {
    id: "paddock-light",
    name: "Paddock Light",
    dark: false,
    ui: {
      bg: "#ffffff", bar: "#f3f4f6", hover: "#e7e9ed", active: "#dcdfe5", border: "#d5d8de", edge: "#bfc4cc",
      text: "#2b303b", strong: "#000000", muted: "#6b7280",
      ok: "#2f8f57", warn: "#b07a12", bad: "#c4443d", off: "#9aa0ab", you: "#2f7bd6",
    },
    term: {
      background: "#ffffff", foreground: "#2b303b", cursor: "#2b303b", selectionBackground: "#c9ddf7",
      ...ansi([
        "#2b303b", "#c4443d", "#2f8f57", "#a06a00", "#2f6fc4", "#9b4fb5", "#1d8a99", "#8a909b",
        "#5c6370", "#d9534b", "#3aa565", "#b98414", "#3f86e0", "#b160cf", "#22a3b5", "#2b303b",
      ]),
    },
  },
  {
    id: "solarized-dark",
    name: "Solarized Dark",
    dark: true,
    ui: {
      bg: "#002b36", bar: "#073642", hover: "#0b4352", active: "#11505f", border: "#0f4654", edge: "#2a5b68",
      text: "#93a1a1", strong: "#fdf6e3", muted: "#657b83",
      ok: "#859900", warn: "#b58900", bad: "#dc322f", off: "#586e75", you: "#268bd2",
    },
    term: {
      background: "#002b36", foreground: "#93a1a1", cursor: "#93a1a1", selectionBackground: "#174956",
      ...ansi([
        "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
        "#586e75", "#cb4b16", "#859900", "#b58900", "#268bd2", "#6c71c4", "#2aa198", "#fdf6e3",
      ]),
    },
  },
  {
    id: "solarized-light",
    name: "Solarized Light",
    dark: false,
    ui: {
      bg: "#fdf6e3", bar: "#eee8d5", hover: "#e4dec9", active: "#d9d3bd", border: "#d8d1ba", edge: "#c2bba3",
      text: "#586e75", strong: "#073642", muted: "#839496",
      ok: "#748600", warn: "#a57a00", bad: "#dc322f", off: "#93a1a1", you: "#268bd2",
    },
    term: {
      background: "#fdf6e3", foreground: "#586e75", cursor: "#586e75", selectionBackground: "#e0dac4",
      ...ansi([
        "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#93a1a1",
        "#586e75", "#cb4b16", "#859900", "#b58900", "#268bd2", "#6c71c4", "#2aa198", "#002b36",
      ]),
    },
  },
  {
    id: "dracula",
    name: "Dracula",
    dark: true,
    ui: {
      bg: "#282a36", bar: "#21222c", hover: "#343746", active: "#44475a", border: "#3a3d4d", edge: "#565a70",
      text: "#f8f8f2", strong: "#ffffff", muted: "#8b93b8",
      ok: "#50fa7b", warn: "#f1fa8c", bad: "#ff5555", off: "#6272a4", you: "#8be9fd",
    },
    term: {
      background: "#282a36", foreground: "#f8f8f2", cursor: "#f8f8f2", selectionBackground: "#44475a",
      ...ansi([
        "#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
        "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff",
      ]),
    },
  },
  {
    id: "nord",
    name: "Nord",
    dark: true,
    ui: {
      bg: "#2e3440", bar: "#3b4252", hover: "#434c5e", active: "#4c566a", border: "#434c5e", edge: "#5a657b",
      text: "#d8dee9", strong: "#eceff4", muted: "#8e9bb3",
      ok: "#a3be8c", warn: "#ebcb8b", bad: "#bf616a", off: "#6d7a92", you: "#88c0d0",
    },
    term: {
      background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", selectionBackground: "#4c566a",
      ...ansi([
        "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0",
        "#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4",
      ]),
    },
  },
  {
    id: "gruvbox-dark",
    name: "Gruvbox Dark",
    dark: true,
    ui: {
      bg: "#282828", bar: "#32302f", hover: "#3c3836", active: "#504945", border: "#45403d", edge: "#665c54",
      text: "#ebdbb2", strong: "#fbf1c7", muted: "#a89984",
      ok: "#b8bb26", warn: "#fabd2f", bad: "#fb4934", off: "#7c6f64", you: "#83a598",
    },
    term: {
      background: "#282828", foreground: "#ebdbb2", cursor: "#ebdbb2", selectionBackground: "#504945",
      ...ansi([
        "#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984",
        "#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2",
      ]),
    },
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    dark: true,
    ui: {
      bg: "#1a1b26", bar: "#16161e", hover: "#232433", active: "#2c2e42", border: "#292b3d", edge: "#3b3f5c",
      text: "#a9b1d6", strong: "#c0caf5", muted: "#6b739c",
      ok: "#9ece6a", warn: "#e0af68", bad: "#f7768e", off: "#565f89", you: "#7aa2f7",
    },
    term: {
      background: "#1a1b26", foreground: "#a9b1d6", cursor: "#c0caf5", selectionBackground: "#33467c",
      ...ansi([
        "#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
        "#414868", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
      ]),
    },
  },
];

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const hex = (c: Rgb) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
/** `a` moved towards `b` by `t` (0 to 1). */
const mix = (a: string, b: string, t: number) => {
  const [x, y] = [rgb(a), rgb(b)];
  return hex(x.map((v, i) => v + (y[i] - v) * t) as Rgb);
};
function luminance(color: string): number {
  const [r, g, b] = rgb(color).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** `color`, pulled towards `towards` until it can be read on `bg`. */
function legible(color: string, bg: string, towards: string, min = 3): string {
  let out = color;
  for (let step = 1; step <= 10 && contrast(out, bg) < min; step++) out = mix(color, towards, step / 10);
  return out;
}

/** A theme made from a terminal colour scheme: the window's colours are worked out from it. */
function derive(name: string, colors: string[]): Theme {
  const [bg, fgRaw, cursor, selection, ...ansi16] = colors;
  const dark = luminance(bg) < 0.4;
  const far = dark ? "#ffffff" : "#000000";
  const fg = legible(fgRaw, bg, far, 4.5);
  const [, red, green, yellow, blue] = ansi16;
  const signal = (c: string) => legible(c, bg, far);
  return {
    id: name.toLowerCase().replace(/\+/g, "-plus").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    name,
    dark,
    ui: {
      bg,
      bar: mix(bg, fg, 0.05),
      hover: mix(bg, fg, 0.1),
      active: mix(bg, fg, 0.16),
      border: mix(bg, fg, 0.13),
      edge: mix(bg, fg, 0.24),
      text: fg,
      strong: mix(fg, far, 0.6),
      muted: legible(mix(fg, bg, 0.45), bg, fg),
      ok: signal(green),
      warn: signal(yellow),
      bad: signal(red),
      off: mix(fg, bg, 0.6),
      you: signal(blue),
    },
    term: { background: bg, foreground: fgRaw, cursor, selectionBackground: selection, ...ansi(ansi16) },
  };
}

/** Paddock's own themes first, then the imported schemes by name. */
export const THEMES: Theme[] = [
  ...BUILT_IN,
  ...PALETTES.map(([name, colors]) => derive(name, colors.split(" "))).filter(
    (theme) => !BUILT_IN.some((own) => own.id === theme.id),
  ),
];

/** Follows the system's light or dark appearance. */
export const SYSTEM = "system";
export const THEME_DEFAULT = "paddock-dark";
export const THEME_IDS = [SYSTEM, ...THEMES.map((t) => t.id)];

const prefersLight = window.matchMedia("(prefers-color-scheme: light)");

export function resolveTheme(id: string): Theme {
  const wanted = id === SYSTEM ? (prefersLight.matches ? "paddock-light" : "paddock-dark") : id;
  return THEMES.find((t) => t.id === wanted) ?? THEMES[0];
}

/** Colours this window with the theme and returns it, for the terminals. */
export function applyTheme(id: string): Theme {
  const theme = resolveTheme(id);
  const root = document.documentElement;
  for (const [name, value] of Object.entries(theme.ui)) root.style.setProperty(`--${name}`, value);
  root.style.colorScheme = theme.dark ? "dark" : "light";
  // The title bar is the system's: ask for the matching one.
  getCurrentWindow()
    .setTheme(id === SYSTEM ? null : theme.dark ? "dark" : "light")
    .catch(() => {});
  return theme;
}

/** Calls back when the system switches between light and dark. */
export function onSystemAppearance(handler: () => void) {
  prefersLight.addEventListener("change", handler);
}
