//! What every UI test starts from: the real pages, served from a build, with
//! the fake daemon (`fake/daemon.ts`) in place of Tauri.
import { test as base, expect, type Locator, type Page } from "@playwright/test";
import type { ClaudeInfo, FakeDaemon, Seed, SessionInfo, Setup, ThemeInfo, UiEvent } from "./fake/types";

export { expect };
export type { Seed, SessionInfo, Setup, ThemeInfo };

export const HOME = "/home/user";
export const ALPHA = `${HOME}/projects/alpha`;
export const BETA = `${HOME}/projects/beta`;

/** A session with a plain shell in it. */
export function shell(id: string, more: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    parent: null,
    name: null,
    branch: null,
    pane_of: null,
    cwd: HOME,
    project: null,
    running: true,
    pid: 100,
    command: null,
    asking: null,
    claude: null,
    ...more,
  };
}

/** A session with Claude Code running in it. */
export function claude(id: string, more: Partial<SessionInfo> = {}, info: Partial<ClaudeInfo> = {}): SessionInfo {
  return shell(id, {
    command: "claude",
    claude: {
      session_id: `conversation-${id}`,
      name: null,
      status: "busy",
      waiting: null,
      activity: null,
      agents: [],
      ...info,
    },
    ...more,
  });
}

/** The test's side of the fake daemon in the page. */
export class Daemon {
  constructor(readonly page: Page) {}

  /** The arguments of every call of `cmd` so far, oldest first. */
  calls(cmd: string): Promise<Record<string, unknown>[]> {
    return this.page.evaluate((cmd) => window.__daemon.calls.filter((c) => c.cmd === cmd).map((c) => c.args), cmd);
  }

  sessions(): Promise<SessionInfo[]> {
    return this.page.evaluate(() => window.__daemon.sessions());
  }

  private run<K extends keyof FakeDaemon>(method: K, ...args: unknown[]): Promise<void> {
    return this.page.evaluate(
      ([method, args]) => {
        (window.__daemon[method as keyof FakeDaemon] as (...a: unknown[]) => void)(...(args as unknown[]));
      },
      [method, args] as const,
    );
  }

  setSessions = (list: SessionInfo[]) => this.run("setSessions", list);
  update = (id: string, patch: Partial<SessionInfo>) => this.run("update", id, patch);
  add = (session: SessionInfo) => this.run("add", session);
  send = (event: UiEvent) => this.run("send", event);
  sendTo = (session: string, event: UiEvent) => this.run("sendTo", session, event);
  sendFeed = (event: UiEvent) => this.run("sendFeed", event);
  emit = (event: string, payload?: unknown) => this.run("emit", event, payload ?? null);
  output = (session: string, text: string) => this.run("output", session, text);
  setSetup = (patch: Partial<Setup>) => this.run("setSetup", patch);
  setSettings = (settings: Record<string, unknown>) => this.run("setSettings", settings);
  fail = (cmd: string, message: string | null) => this.run("fail", cmd, message);
  hold = (cmd: string) => this.run("hold", cmd);
  release = (cmd: string) => this.run("release", cmd);

  themes(): Promise<ThemeInfo[]> {
    return this.page.evaluate(() => window.__daemon.themes);
  }

  notifications(): Promise<{ title: string; body: string }[]> {
    return this.page.evaluate(() => window.__daemon.notifications);
  }

  /** The settings as last saved, or undefined if none were. */
  async savedSettings(): Promise<Record<string, unknown> | undefined> {
    const saves = await this.calls("set_settings");
    return saves.at(-1)?.settings as Record<string, unknown> | undefined;
  }
}

export const test = base.extend<{ guard: void }>({
  // Every test also fails on an error thrown in the page, and on a command
  // the fake daemon does not know: that is a command the app has gained and
  // the fake has not.
  guard: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await use();
      const unknown = await page.evaluate(() => window.__daemon?.unknown ?? []).catch(() => []);
      expect(errors, "errors thrown in the page").toEqual([]);
      expect(unknown, "commands the fake daemon has no answer for").toEqual([]);
    },
    { auto: true },
  ],
});

async function open(page: Page, path: string, seed: Seed): Promise<Daemon> {
  await page.addInitScript(
    (seed) => {
      window.__PADDOCK_SEED__ = seed;
      Object.defineProperty(Navigator.prototype, "platform", { get: () => seed.platform });
      // Only on the first load: a reload must find what the app itself saved.
      if (!sessionStorage.getItem("__seeded")) {
        for (const [key, value] of Object.entries(seed.storage ?? {})) localStorage.setItem(key, value);
        sessionStorage.setItem("__seeded", "1");
      }
    },
    { platform: "MacIntel", ...seed },
  );
  await page.goto(path);
  return new Daemon(page);
}

/** Opens the main window. Resolves once it has heard from the daemon. */
export async function openMain(page: Page, seed: Seed = {}): Promise<Daemon> {
  const daemon = await open(page, "/index.html", seed);
  await expect(page.locator("#state")).not.toHaveText("connecting");
  return daemon;
}

/** Opens the Settings window, at the size the app gives it. */
export async function openSettings(page: Page, seed: Seed = {}): Promise<Daemon> {
  await page.setViewportSize({ width: 560, height: 600 });
  const daemon = await open(page, "/settings.html", seed);
  await expect.poll(() => daemon.calls("get_settings")).toHaveLength(1);
  return daemon;
}

/** The key held for the app's shortcuts: ⌘ on macOS, Ctrl+Shift elsewhere. */
export function shortcut(key: string, seed: Seed = {}): string {
  return (seed.platform ?? "MacIntel").startsWith("Mac") ? `Meta+${key}` : `Control+Shift+${key}`;
}

// --- the terminals of the session on screen -----------------------------------

/** The view of the session being shown. */
export const view = (page: Page): Locator => page.locator("#terminals > .view:not([hidden])");
export const cells = (page: Page): Locator => view(page).locator(".cell");
export const cell = (page: Page, id: string): Locator => view(page).locator(`.cell[data-id="${id}"]`);

/** The ids of the terminals on screen, in document order. */
export function shownIds(page: Page): Promise<string[]> {
  return cells(page).evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.id!));
}

/** Splits terminal `id` with its hover button and returns the new terminal's id. */
export async function splitPane(page: Page, id: string, dir: "right" | "down"): Promise<string> {
  const before = await shownIds(page);
  await cell(page, id).hover();
  await cell(page, id).locator(`.tools button[title^="Split ${dir}"]`).click();
  await expect(cells(page)).toHaveCount(before.length + 1);
  const added = (await shownIds(page)).filter((x) => !before.includes(x));
  expect(added).toHaveLength(1);
  return added[0];
}

/** Closes terminal `id` with its hover button. */
export async function closePane(page: Page, id: string) {
  const count = await cells(page).count();
  await cell(page, id).hover();
  await cell(page, id).locator(".tools button.x").click();
  await expect(cells(page)).toHaveCount(count - 1);
}

export interface Box {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where each terminal on screen is, relative to the space for terminals. */
export function boxes(page: Page): Promise<Box[]> {
  return page.evaluate(() => {
    const origin = document.getElementById("terminals")!.getBoundingClientRect();
    return [...document.querySelectorAll<HTMLElement>("#terminals > .view:not([hidden]) .cell")].map((node) => {
      const r = node.getBoundingClientRect();
      return { id: node.dataset.id!, x: r.x - origin.x, y: r.y - origin.y, width: r.width, height: r.height };
    });
  });
}

/** Everything wrong with how the terminals on screen fill the space they
 *  have. Empty when the view covers the whole terminal area, every split's
 *  sides and dividers cover the split from edge to edge without overlapping,
 *  and each terminal is drawn to the size of its cell. */
export function fillProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const TOLERANCE = 1;
    const near = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE;
    const name = (node: Element) =>
      node.classList.contains("cell") ? `terminal ${(node as HTMLElement).dataset.id}` : `the ${node.className}`;
    const same = (what: string, inner: DOMRect, where: string, outer: DOMRect) => {
      for (const side of ["left", "right", "top", "bottom"] as const) {
        if (!near(inner[side], outer[side])) {
          problems.push(`${what}: ${side} edge at ${inner[side]}, but ${where} has it at ${outer[side]}`);
        }
      }
    };

    const area = document.getElementById("terminals")!;
    const shown = [...area.querySelectorAll<HTMLElement>(":scope > .view:not([hidden])")];
    if (shown.length !== 1) return [`${shown.length} views are shown`];
    const view = shown[0];
    same("the view", view.getBoundingClientRect(), "the terminal area", area.getBoundingClientRect());
    if (view.children.length !== 1) problems.push(`the view has ${view.children.length} children`);

    const walk = (node: Element, where: string) => {
      const rect = node.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) problems.push(`${name(node)} is ${rect.width}x${rect.height}`);
      if (node.classList.contains("cell")) {
        // The terminal itself: drawn in the cell, and up to its far edges
        // but for less than a character and the scrollbar.
        const screen = node.querySelector(".xterm-screen")?.getBoundingClientRect();
        const pane = node.querySelector(".pane")?.getBoundingClientRect();
        if (!screen || !pane) {
          problems.push(`${name(node)} has no terminal in it`);
          return;
        }
        if (pane.right > rect.right + TOLERANCE || pane.bottom > rect.bottom + TOLERANCE) {
          problems.push(`${name(node)}: its terminal reaches outside the cell`);
        }
        if (screen.right > pane.right + TOLERANCE || screen.bottom > pane.bottom + TOLERANCE) {
          problems.push(`${name(node)}: drawn ${screen.width}x${screen.height} in a space of ${pane.width}x${pane.height}`);
        }
        if (pane.right - screen.right > 40 || pane.bottom - screen.bottom > 40) {
          problems.push(`${name(node)}: drawn only ${screen.width}x${screen.height} in a space of ${pane.width}x${pane.height}`);
        }
        return;
      }
      const across = (node as HTMLElement).dataset.dir === "row";
      const [start, end, crossStart, crossEnd] = across
        ? (["left", "right", "top", "bottom"] as const)
        : (["top", "bottom", "left", "right"] as const);
      const kids = [...node.children];
      let at = rect[start];
      for (const kid of kids) {
        const r = kid.getBoundingClientRect();
        const label = kid.classList.contains("gutter") ? "a divider" : name(kid);
        if (!near(r[start], at)) problems.push(`${label} in ${where}: starts at ${r[start]}, expected ${at}`);
        if (!near(r[crossStart], rect[crossStart]) || !near(r[crossEnd], rect[crossEnd])) {
          problems.push(`${label} in ${where}: spans ${r[crossStart]}..${r[crossEnd]} across, not ${rect[crossStart]}..${rect[crossEnd]}`);
        }
        at = r[end];
      }
      if (!near(at, rect[end])) {
        problems.push(`${where}: its sides end at ${at}, leaving ${rect[end] - at}px unused before ${rect[end]}`);
      }
      kids.forEach((kid, i) => {
        if (!kid.classList.contains("gutter")) walk(kid, `${where} > ${(node as HTMLElement).dataset.dir} #${i / 2 + 1}`);
      });
    };
    const root = view.firstElementChild;
    if (root) {
      same(name(root), root.getBoundingClientRect(), "the view", view.getBoundingClientRect());
      walk(root, "view");
    }
    return problems;
  });
}

/** Waits until the terminals on screen fill their space. */
export async function expectFilled(page: Page) {
  await expect.poll(() => fillProblems(page), { message: "the terminals fill the window" }).toEqual([]);
}

/** The arrangements the app has saved, by session. */
export function savedLayouts(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => JSON.parse(localStorage.getItem("paddock.layouts") ?? "{}"));
}
