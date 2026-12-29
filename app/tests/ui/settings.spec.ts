//! The Settings window: its three tabs, the gallery of themes, the form, and
//! the Setup tab with the skill, the hook and the background service.
import type { Page } from "@playwright/test";
import { expect, openSettings, test, type Daemon, type ThemeInfo } from "./harness";

const tab = (page: Page, name: string) => page.locator("#tabs button", { hasText: name });
const cards = (page: Page) => page.locator("#gallery .card");
const shownCards = (page: Page) => page.locator("#gallery .card:not([hidden])");
/** The names on the cards that are shown, in order. */
const shownNames = (page: Page) => shownCards(page).locator(".name").allTextContents();
/** The id of the theme whose card is marked as the one in use. */
const picked = (page: Page) => page.locator("#gallery input:checked").inputValue();
/** The theme the window itself is coloured with, by its background. */
const background = (page: Page) => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg"));

/** Opens Settings on the Themes tab, with `theme` in use. */
async function openThemes(page: Page, theme = "paddock-dark"): Promise<{ daemon: Daemon; themes: ThemeInfo[] }> {
  const daemon = await openSettings(page, { settings: { theme }, pane: "themes" });
  await expect(page.locator("#themes")).toBeVisible();
  return { daemon, themes: await daemon.themes() };
}

test.describe("tabs", () => {
  const panes = { General: "#settings", Themes: "#themes", Setup: "#setup" };

  test("the window opens on General and each tab shows its pane alone", async ({ page }) => {
    await openSettings(page);
    const shows = async (name: keyof typeof panes) => {
      for (const [other, pane] of Object.entries(panes)) {
        await expect(tab(page, other)).toHaveAttribute("aria-selected", String(other === name));
        await expect(page.locator(pane)).toBeVisible({ visible: other === name });
      }
    };
    await shows("General");
    await tab(page, "Themes").click();
    await shows("Themes");
    await tab(page, "Setup").click();
    await shows("Setup");
    await tab(page, "General").click();
    await shows("General");
  });

  test("it opens on the pane the app asks for", async ({ page }) => {
    await openSettings(page, { pane: "setup" });
    await expect(page.locator("#setup")).toBeVisible();
    await expect(tab(page, "Setup")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#settings")).toBeHidden();
  });

  test("another window can ask for a pane while it is open", async ({ page }) => {
    const daemon = await openSettings(page);
    await expect(page.locator("#settings")).toBeVisible();
    await daemon.emit("pane", "setup");
    await expect(page.locator("#setup")).toBeVisible();
    await daemon.emit("pane", "themes");
    await expect(page.locator("#themes")).toBeVisible();
    await expect(page.locator("#setup")).toBeHidden();
  });

  test("it comes back on the pane it was left on", async ({ page }) => {
    await openSettings(page);
    await tab(page, "Themes").click();
    await page.reload();
    await expect(page.locator("#themes")).toBeVisible();
    await expect(tab(page, "Themes")).toHaveAttribute("aria-selected", "true");
  });

  test("Esc closes the window", async ({ page }) => {
    const daemon = await openSettings(page);
    await page.keyboard.press("Escape");
    await expect.poll(() => daemon.calls("plugin:window|close")).toEqual([{ label: "settings" }]);
  });
});

test.describe("themes", () => {
  test("the gallery has a card for Match System and one for every theme", async ({ page }) => {
    const { themes } = await openThemes(page);
    // Not a number written down here: whatever `THEMES` holds.
    expect(themes.length).toBeGreaterThan(20);
    await expect(cards(page)).toHaveCount(themes.length + 1);
    expect(await cards(page).locator(".name").allTextContents()).toEqual(["Match System", ...themes.map((t) => t.name)]);
    expect(await cards(page).locator("input").evaluateAll((nodes) => nodes.map((n) => (n as HTMLInputElement).value))).toEqual([
      "system",
      ...themes.map((t) => t.id),
    ]);
    // Each preview is drawn in its theme's own background.
    const drawn = await cards(page).evaluateAll((nodes) =>
      nodes.slice(1).map((n) => getComputedStyle(n.querySelector(".shot")!).backgroundColor),
    );
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
    expect(drawn).toEqual(themes.map((t) => rgb(t.bg)));
  });

  test("the theme in use is marked and in view", async ({ page }) => {
    const { daemon, themes } = await openThemes(page);
    expect(await picked(page)).toBe("paddock-dark");
    // The last theme of the list, far down, chosen while this window was closed.
    const last = themes.at(-1)!;
    await daemon.setSettings({ theme: last.id });
    await page.reload();
    await expect(page.locator("#themes")).toBeVisible();
    await expect.poll(() => picked(page)).toBe(last.id);
    await expect(cards(page).last()).toBeInViewport();
    expect(await background(page)).toBe(last.bg);
    expect(await daemon.calls("set_settings")).toEqual([]);
  });

  test("clicking a card applies its theme at once and saves it", async ({ page }) => {
    const { daemon, themes } = await openThemes(page);
    expect(await picked(page)).toBe("paddock-dark");
    const light = themes.find((t) => t.id === "paddock-light")!;
    await cards(page).filter({ has: page.locator('input[value="paddock-light"]') }).click();
    expect(await picked(page)).toBe("paddock-light");
    await expect.poll(() => background(page)).toBe(light.bg);
    expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toBe("light");
    expect((await daemon.savedSettings())?.theme).toBe("paddock-light");
    // The title bar is asked to match.
    expect((await daemon.calls("plugin:window|set_theme")).at(-1)).toEqual({ label: "settings", value: "light" });

    const other = themes.find((t) => t.dark && !t.id.startsWith("paddock"))!;
    await cards(page).filter({ has: page.locator(`input[value="${other.id}"]`) }).click();
    await expect.poll(() => background(page)).toBe(other.bg);
    expect((await daemon.savedSettings())?.theme).toBe(other.id);
    expect(await daemon.calls("set_settings")).toHaveLength(2);
    // The rest of the settings are saved as they were.
    expect(await daemon.savedSettings()).toMatchObject({ fontSize: 13, cursorBlink: true, projectNames: {} });
  });

  test("Match System follows the system's appearance", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    const { daemon, themes } = await openThemes(page);
    const bg = (id: string) => themes.find((t) => t.id === id)!.bg;
    await cards(page).first().click();
    expect((await daemon.savedSettings())?.theme).toBe("system");
    await expect.poll(() => background(page)).toBe(bg("paddock-light"));
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(() => background(page)).toBe(bg("paddock-dark"));
    expect((await daemon.calls("plugin:window|set_theme")).at(-1)).toEqual({ label: "settings", value: null });
  });

  test("the arrow keys move between cards, three to a row, and apply", async ({ page }) => {
    // Cards: Match System, then the themes. The theme in use is the second card.
    const { daemon, themes } = await openThemes(page);
    const ids = ["system", ...themes.map((t) => t.id)];
    expect(await picked(page)).toBe(ids[1]);
    const press = async (key: string, to: number) => {
      await page.keyboard.press(key);
      expect(await picked(page), `after ${key}`).toBe(ids[to]);
      expect((await daemon.savedSettings())?.theme).toBe(ids[to]);
    };
    await press("ArrowRight", 2);
    await press("ArrowRight", 3);
    await press("ArrowDown", 6);
    await press("ArrowDown", 9);
    await press("ArrowLeft", 8);
    await press("ArrowUp", 5);
    await press("ArrowUp", 2);
    // Each move was applied, the last one included.
    expect(await daemon.calls("set_settings")).toHaveLength(7);
    await expect.poll(() => background(page)).toBe(themes[1].bg);

    // The gallery really is three cards wide: down lands straight below.
    const x = (i: number) => cards(page).nth(i).evaluate((n) => n.getBoundingClientRect().x);
    const y = (i: number) => cards(page).nth(i).evaluate((n) => n.getBoundingClientRect().y);
    expect(await x(5)).toBe(await x(2));
    expect(await y(5)).toBeGreaterThan(await y(2));
    expect(await y(0)).toBe(await y(2));
    expect(await y(3)).toBeGreaterThan(await y(2));
  });

  test("the arrow keys stop at the ends of the list", async ({ page }) => {
    const { daemon, themes } = await openThemes(page);
    // From the second card there is no row above.
    await page.keyboard.press("ArrowUp");
    expect(await picked(page)).toBe("paddock-dark");
    await page.keyboard.press("ArrowLeft");
    expect(await picked(page)).toBe("system");
    await page.keyboard.press("ArrowLeft");
    expect(await picked(page)).toBe("system");
    expect(await daemon.calls("set_settings")).toHaveLength(1);

    const last = themes.at(-1)!;
    await cards(page).last().click();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    expect(await picked(page)).toBe(last.id);
    await page.keyboard.press("ArrowLeft");
    expect(await picked(page)).toBe(themes.at(-2)!.id);
  });

  test("a card reached with the keys is brought into view", async ({ page }) => {
    const { themes } = await openThemes(page);
    for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowDown");
    const id = themes[24].id;
    expect(await picked(page)).toBe(id);
    await expect(cards(page).filter({ has: page.locator(`input[value="${id}"]`) })).toBeInViewport({ ratio: 1 });
  });

  test("the arrow keys do nothing on the other tabs, or with a modifier held", async ({ page }) => {
    const { daemon } = await openThemes(page);
    await page.keyboard.press("Meta+ArrowRight");
    await page.keyboard.press("Control+ArrowDown");
    await page.keyboard.press("Alt+ArrowRight");
    await tab(page, "General").click();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await tab(page, "Setup").click();
    await page.keyboard.press("ArrowDown");
    expect(await daemon.calls("set_settings")).toEqual([]);
    await tab(page, "Themes").click();
    expect(await picked(page)).toBe("paddock-dark");
  });

  test("search narrows the gallery to the names that match every word", async ({ page }) => {
    const { themes } = await openThemes(page);
    const matching = (text: string) => {
      const words = text.toLowerCase().split(/\s+/).filter(Boolean);
      return ["Match System", ...themes.map((t) => t.name)].filter((name) => words.every((w) => name.toLowerCase().includes(w)));
    };
    const sample = themes.find((t) => t.name.includes(" ") && !t.name.startsWith("Paddock"))!.name;
    const [first, second] = sample.split(" ");

    await page.locator("#filter").fill(first.toUpperCase());
    expect(await shownNames(page)).toEqual(matching(first));
    expect(matching(first).length).toBeGreaterThan(0);
    expect(matching(first).length).toBeLessThan(themes.length);
    // The words in any order.
    await page.locator("#filter").fill(`${second}  ${first}`);
    expect(await shownNames(page)).toEqual(matching(`${second} ${first}`));
    expect(await shownNames(page)).toContain(sample);
    await expect(page.locator("#none")).toBeHidden();

    await page.locator("#filter").fill("no theme is called this");
    await expect(shownCards(page)).toHaveCount(0);
    await expect(page.locator("#none")).toBeVisible();

    await page.locator("#filter").fill("");
    await expect(shownCards(page)).toHaveCount(themes.length + 1);
    await expect(page.locator("#none")).toBeHidden();
  });

  test("All, Dark and Light show the themes of that kind, Match System always", async ({ page }) => {
    const { themes } = await openThemes(page);
    const kind = (name: string) => page.locator("#kind button", { hasText: name });
    const names = (dark: boolean) => ["Match System", ...themes.filter((t) => t.dark === dark).map((t) => t.name)];
    expect(names(true).length).toBeGreaterThan(1);
    expect(names(false).length).toBeGreaterThan(1);

    await kind("Dark").click();
    await expect(kind("Dark")).toHaveAttribute("aria-pressed", "true");
    await expect(kind("All")).toHaveAttribute("aria-pressed", "false");
    expect(await shownNames(page)).toEqual(names(true));

    await kind("Light").click();
    await expect(kind("Light")).toHaveAttribute("aria-pressed", "true");
    await expect(kind("Dark")).toHaveAttribute("aria-pressed", "false");
    expect(await shownNames(page)).toEqual(names(false));

    // Together with the search.
    await page.locator("#filter").fill("paddock");
    expect(await shownNames(page)).toEqual(["Paddock Light"]);
    await kind("Dark").click();
    expect(await shownNames(page)).toEqual(["Paddock Dark"]);

    await kind("All").click();
    expect(await shownNames(page)).toEqual(["Paddock Dark", "Paddock Light"]);
    await page.locator("#filter").fill("");
    await expect(shownCards(page)).toHaveCount(themes.length + 1);
  });

  test("the arrow keys walk only the cards that are shown", async ({ page }) => {
    const { daemon, themes } = await openThemes(page);
    await page.locator("#kind button", { hasText: "Light" }).click();
    const light = themes.filter((t) => !t.dark).map((t) => t.id);
    expect(light.length).toBeGreaterThan(5);
    // The theme in use is a dark one, now hidden: the first key goes to the first card shown.
    await page.keyboard.press("ArrowDown");
    expect(await picked(page)).toBe("system");
    await page.keyboard.press("ArrowDown");
    expect(await picked(page)).toBe(light[2]);
    await page.keyboard.press("ArrowRight");
    expect(await picked(page)).toBe(light[3]);
    await page.keyboard.press("ArrowUp");
    expect(await picked(page)).toBe(light[0]);
    expect((await daemon.savedSettings())?.theme).toBe(light[0]);
  });

  test("in the search field left and right move the caret, up and down the theme", async ({ page }) => {
    const { daemon, themes } = await openThemes(page);
    await page.locator("#filter").click();
    await page.keyboard.type("ad");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.type("x");
    await expect(page.locator("#filter")).toHaveValue("axd");
    expect(await daemon.calls("set_settings")).toEqual([]);

    await page.locator("#filter").fill("");
    await page.keyboard.press("ArrowDown");
    expect(await picked(page)).toBe(themes[3].id);
    await page.keyboard.press("ArrowRight");
    expect(await picked(page)).toBe(themes[3].id);
  });

  test("a theme chosen in another window is marked here", async ({ page }) => {
    const { daemon, themes } = await openThemes(page);
    await daemon.emit("settings", { theme: themes[7].id });
    await expect.poll(() => picked(page)).toBe(themes[7].id);
    await expect.poll(() => background(page)).toBe(themes[7].bg);
    expect(await daemon.calls("set_settings")).toEqual([]);
  });
});

test.describe("general", () => {
  test("a first run shows the defaults", async ({ page }) => {
    await openSettings(page);
    await expect(page.locator("#fontFamily")).toHaveValue("");
    await expect(page.locator("#fontSize")).toHaveValue("13");
    await expect(page.locator("#scrollback")).toHaveValue("10000");
    await expect(page.locator("#uiFontSize")).toHaveValue("12");
    for (const id of ["cursorBlink", "notifyAsking", "notifyFinished", "contextLine", "groupAgents"]) {
      await expect(page.locator(`#${id}`)).toBeChecked();
    }
  });

  test("the saved settings are shown, and every change is saved at once", async ({ page }) => {
    const daemon = await openSettings(page, {
      settings: { fontFamily: "JetBrains Mono", fontSize: 15, scrollback: 5000, cursorBlink: false, notifyFinished: false },
    });
    await expect(page.locator("#fontFamily")).toHaveValue("JetBrains Mono");
    await expect(page.locator("#fontSize")).toHaveValue("15");
    await expect(page.locator("#scrollback")).toHaveValue("5000");
    await expect(page.locator("#cursorBlink")).not.toBeChecked();
    await expect(page.locator("#notifyAsking")).toBeChecked();
    await expect(page.locator("#notifyFinished")).not.toBeChecked();

    await page.locator("#fontSize").fill("18");
    expect(await daemon.savedSettings()).toMatchObject({ fontSize: 18, fontFamily: "JetBrains Mono", scrollback: 5000 });
    await page.locator("#cursorBlink").check();
    expect(await daemon.savedSettings()).toMatchObject({ fontSize: 18, cursorBlink: true });
    await page.locator("#contextLine").uncheck();
    expect(await daemon.savedSettings()).toMatchObject({ contextLine: false });
    await page.locator("#uiFontSize").fill("16");
    expect(await daemon.savedSettings()).toMatchObject({ uiFontSize: 16, fontSize: 18 });
    await page.locator("#uiFontSize").fill("40");
    expect((await daemon.savedSettings())?.uiFontSize).toBe(20);
    await page.locator("#fontFamily").fill("  Fira Code ");
    expect(await daemon.savedSettings()).toMatchObject({ fontFamily: "Fira Code" });
  });

  test("a size out of range is pulled into range, and an empty one keeps the size in use", async ({ page }) => {
    const daemon = await openSettings(page);
    await page.locator("#fontSize").fill("99");
    expect((await daemon.savedSettings())?.fontSize).toBe(32);
    // The field says what was kept once it is left.
    await page.locator("#scrollback").focus();
    await expect(page.locator("#fontSize")).toHaveValue("32");

    await page.locator("#fontSize").fill("");
    expect((await daemon.savedSettings())?.fontSize).toBe(32);
    await page.locator("#scrollback").fill("5");
    expect((await daemon.savedSettings())?.scrollback).toBe(100);
  });

  test("Restore Defaults resets everything but the names given to projects", async ({ page }) => {
    const projectNames = { "/home/user/projects/alpha": "Main app" };
    const daemon = await openSettings(page, {
      settings: { theme: "paddock-light", fontSize: 20, cursorBlink: false, contextLine: false, projectNames },
    });
    await expect(page.locator("#fontSize")).toHaveValue("20");
    await page.locator("#reset").click();
    await expect(page.locator("#fontSize")).toHaveValue("13");
    await expect(page.locator("#cursorBlink")).toBeChecked();
    expect(await daemon.savedSettings()).toEqual({
      theme: "paddock-dark",
      fontFamily: "",
      fontSize: 13,
      cursorBlink: true,
      uiFontSize: 12,
      scrollback: 10000,
      notifyAsking: true,
      notifyFinished: true,
      contextLine: true,
      groupAgents: true,
      projectNames,
    });
  });

  test("settings changed in another window show up, but not in the field being typed in", async ({ page }) => {
    const daemon = await openSettings(page);
    await page.locator("#fontSize").focus();
    await daemon.emit("settings", { fontSize: 20, scrollback: 2000, cursorBlink: false });
    await expect(page.locator("#scrollback")).toHaveValue("2000");
    await expect(page.locator("#cursorBlink")).not.toBeChecked();
    await expect(page.locator("#fontSize")).toHaveValue("13");
  });
});

test.describe("setup", () => {
  const good = { app: "0.1.15", daemon: "0.1.15", daemon_stale: false, skill: "current", hook: "current" } as const;
  const openSetup = async (page: Page, setup: Parameters<Daemon["setSetup"]>[0]) => {
    const daemon = await openSettings(page, { setup, pane: "setup" });
    await expect(page.locator("#daemon-state")).not.toBeEmpty();
    return daemon;
  };
  const state = (page: Page, id: string) => page.locator(`#${id}-state`);

  test("with everything in order it says so and offers nothing to install", async ({ page }) => {
    await openSetup(page, good);
    await expect(state(page, "skill")).toHaveText("Installed");
    await expect(state(page, "skill")).toHaveAttribute("data-good", "true");
    await expect(page.locator("#skill-install")).toBeHidden();
    await expect(page.locator("#skill-path")).toHaveText("~/.claude/skills/paddock-workers/SKILL.md");
    await expect(state(page, "hook")).toHaveText("Set up");
    await expect(state(page, "hook")).toHaveAttribute("data-good", "true");
    await expect(page.locator("#hook-install")).toBeHidden();
    await expect(state(page, "daemon")).toHaveText("0.1.15, the same as this app");
    await expect(state(page, "daemon")).toHaveAttribute("data-good", "true");
    await expect(page.locator("#restart")).toBeVisible();
    await expect(page.locator("#restart-ask")).toBeHidden();
    await expect(page.locator("#setup-error")).toBeHidden();
  });

  test("a missing skill and hook are offered for installing", async ({ page }) => {
    await openSetup(page, { ...good, skill: "missing", hook: "missing" });
    await expect(state(page, "skill")).toHaveText("Not installed");
    await expect(state(page, "skill")).toHaveAttribute("data-good", "false");
    await expect(page.locator("#skill-install")).toBeVisible();
    await expect(page.locator("#skill-install")).toHaveText("Install");
    await expect(state(page, "hook")).toHaveText("Not set up");
    await expect(state(page, "hook")).toHaveAttribute("data-good", "false");
    await expect(page.locator("#hook-install")).toHaveText("Install");
  });

  test("a skill and hook that differ from the app's are offered for updating", async ({ page }) => {
    await openSetup(page, { ...good, skill: "outdated", hook: "outdated" });
    await expect(state(page, "skill")).toHaveText("Differs from the one in this app");
    await expect(page.locator("#skill-install")).toHaveText("Update");
    await expect(state(page, "hook")).toHaveText("Differs from the one in this app");
    await expect(page.locator("#hook-install")).toHaveText("Update");
    await expect(state(page, "hook")).toHaveAttribute("data-good", "false");
  });

  const versions = [
    { name: "an older service", setup: { daemon: "0.1.12", daemon_stale: true }, text: "0.1.12 (this app is 0.1.15)", good: "false", title: "Restart it to get everything this app shows." },
    { name: "an older service that is still good enough", setup: { daemon: "0.1.14", daemon_stale: false }, text: "0.1.14 (this app is 0.1.15)", good: "true", title: "" },
    { name: "a service too old to say its version", setup: { daemon: "", daemon_stale: true }, text: "Older than 0.1.11 (this app is 0.1.15)", good: "false", title: "Restart it to get everything this app shows." },
    { name: "no service", setup: { daemon: null, daemon_stale: false }, text: "Not running (this app is 0.1.15)", good: "false", title: "" },
  ];
  for (const v of versions) {
    test(`the version line for ${v.name}`, async ({ page }) => {
      await openSetup(page, { ...good, ...v.setup });
      await expect(state(page, "daemon")).toHaveText(v.text);
      await expect(state(page, "daemon")).toHaveAttribute("data-good", v.good);
      await expect(state(page, "daemon")).toHaveAttribute("title", v.title);
    });
  }

  test("Install calls install_skill, and the pane shows the result", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, skill: "missing", hook: "missing" });
    await page.locator("#skill-install").click();
    await expect(state(page, "skill")).toHaveText("Installed");
    await expect(page.locator("#skill-install")).toBeHidden();
    expect(await daemon.calls("install_skill")).toHaveLength(1);
    // Only that one.
    expect(await daemon.calls("install_hook")).toEqual([]);
    expect(await daemon.calls("restart_daemon")).toEqual([]);
    await expect(state(page, "hook")).toHaveText("Not set up");
  });

  test("Install calls install_hook, and the pane shows the result", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, skill: "missing", hook: "missing" });
    await page.locator("#hook-install").click();
    await expect(state(page, "hook")).toHaveText("Set up");
    await expect(page.locator("#hook-install")).toBeHidden();
    expect(await daemon.calls("install_hook")).toHaveLength(1);
    expect(await daemon.calls("install_skill")).toEqual([]);
    await expect(state(page, "skill")).toHaveText("Not installed");
  });

  test("Update calls the same commands", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, skill: "outdated", hook: "outdated" });
    await page.locator("#skill-install").click();
    await page.locator("#hook-install").click();
    await expect(state(page, "skill")).toHaveText("Installed");
    await expect(state(page, "hook")).toHaveText("Set up");
    expect(await daemon.calls("install_skill")).toHaveLength(1);
    expect(await daemon.calls("install_hook")).toHaveLength(1);
  });

  test("an install that fails says why, and the next try clears it", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, hook: "missing" });
    await daemon.fail("install_hook", "cannot write settings.json: permission denied");
    await page.locator("#hook-install").click();
    await expect(page.locator("#setup-error")).toBeVisible();
    await expect(page.locator("#setup-error")).toHaveText("cannot write settings.json: permission denied");
    await expect(state(page, "hook")).toHaveText("Not set up");

    await daemon.fail("install_hook", null);
    await page.locator("#hook-install").click();
    await expect(page.locator("#setup-error")).toBeHidden();
    await expect(state(page, "hook")).toHaveText("Set up");
  });

  test("Restart asks first, and Cancel restarts nothing", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, daemon: "0.1.12", daemon_stale: true });
    await page.locator("#restart").click();
    await expect(page.locator("#restart-ask")).toBeVisible();
    await expect(page.locator("#restart-ask .warn")).toContainText("ends whatever is running in every terminal");
    await expect(page.locator("#restart")).toBeHidden();
    expect(await daemon.calls("restart_daemon")).toEqual([]);

    await page.locator("#restart-no").click();
    await expect(page.locator("#restart-ask")).toBeHidden();
    await expect(page.locator("#restart")).toBeVisible();
    expect(await daemon.calls("restart_daemon")).toEqual([]);
    await expect(state(page, "daemon")).toHaveText("0.1.12 (this app is 0.1.15)");
  });

  test("Restart Now restarts the service, once, and shows the new version", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, daemon: "0.1.12", daemon_stale: true });
    await daemon.hold("restart_daemon");
    await page.locator("#restart").click();
    await page.locator("#restart-yes").click();
    // While it restarts: the question is gone and the button cannot be pressed again.
    await expect(page.locator("#restart-ask")).toBeHidden();
    await expect(page.locator("#restart")).toBeVisible();
    await expect(page.locator("#restart")).toBeDisabled();
    await expect(state(page, "daemon")).toHaveText("0.1.12 (this app is 0.1.15)");

    await daemon.release("restart_daemon");
    await expect(page.locator("#restart")).toBeEnabled();
    await expect(state(page, "daemon")).toHaveText("0.1.15, the same as this app");
    await expect(state(page, "daemon")).toHaveAttribute("data-good", "true");
    expect(await daemon.calls("restart_daemon")).toHaveLength(1);
    expect(await daemon.calls("install_skill")).toEqual([]);
    expect(await daemon.calls("install_hook")).toEqual([]);
  });

  test("a restart that fails says why and leaves the button usable", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, daemon: "0.1.12", daemon_stale: true });
    await daemon.fail("restart_daemon", "the daemon (process 4242) did not stop");
    await page.locator("#restart").click();
    await page.locator("#restart-yes").click();
    await expect(page.locator("#setup-error")).toHaveText("the daemon (process 4242) did not stop");
    await expect(page.locator("#restart")).toBeEnabled();
    await expect(state(page, "daemon")).toHaveText("0.1.12 (this app is 0.1.15)");
  });

  test("the pane follows changes made elsewhere", async ({ page }) => {
    const daemon = await openSetup(page, { ...good, skill: "missing" });
    await expect(state(page, "skill")).toHaveText("Not installed");
    // Installed from the other window, which announces it.
    await daemon.setSetup({ skill: "current" });
    await daemon.emit("setup");
    await expect(state(page, "skill")).toHaveText("Installed");
    // Removed by hand: seen when the window gets the focus back.
    await daemon.setSetup({ hook: "missing" });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(state(page, "hook")).toHaveText("Not set up");
  });

  test("the status is not asked for until the pane is opened", async ({ page }) => {
    const daemon = await openSettings(page);
    await expect(page.locator("#settings")).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    expect(await daemon.calls("setup_status")).toEqual([]);
    await tab(page, "Setup").click();
    await expect(state(page, "skill")).toHaveText("Installed");
    expect(await daemon.calls("setup_status")).toHaveLength(1);
  });
});
