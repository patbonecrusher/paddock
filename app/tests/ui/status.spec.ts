//! The status bar: the note that says the skill, the hook or the background
//! service needs attention, and what it says about the connection.
import { cells, claude, expect, openMain, shell, shortcut, test } from "./harness";

const note = (page: import("@playwright/test").Page) => page.locator("#setup-note");

test.describe("setup note", () => {
  test("there is none while everything is in order", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a")] });
    await expect.poll(() => daemon.calls("setup_status")).toHaveLength(1);
    await expect(note(page)).toBeHidden();
  });

  const cases = [
    { setup: { skill: "missing" }, text: "Workers skill not installed" },
    { setup: { skill: "outdated" }, text: "Workers skill differs from this app's" },
    { setup: { hook: "missing" }, text: "Hook not set up" },
    { setup: { hook: "outdated" }, text: "Hook differs from this app's" },
    { setup: { daemon: "0.1.12", daemon_stale: true }, text: "Background service needs a restart" },
  ] as const;
  for (const c of cases) {
    test(`it says "${c.text}"`, async ({ page }) => {
      await openMain(page, { sessions: [shell("a")], setup: c.setup });
      await expect(note(page)).toBeVisible();
      await expect(note(page)).toHaveText(c.text);
      await expect(note(page)).toHaveAttribute("title", `${c.text}\nClick to open Settings > Setup`);
    });
  }

  test("several things are counted, and listed in the tooltip", async ({ page }) => {
    await openMain(page, { setup: { skill: "missing", hook: "outdated", daemon: "0.1.12", daemon_stale: true } });
    await expect(note(page)).toHaveText("3 setup items");
    await expect(note(page)).toHaveAttribute(
      "title",
      "Workers skill not installed\nHook differs from this app's\nBackground service needs a restart\nClick to open Settings > Setup",
    );
  });

  test("an older service that is not stale is nothing to report", async ({ page }) => {
    const daemon = await openMain(page, { setup: { daemon: "0.1.14", daemon_stale: false } });
    await expect.poll(() => daemon.calls("setup_status")).toHaveLength(1);
    await expect(note(page)).toBeHidden();
  });

  test("clicking it opens Settings on the Setup tab", async ({ page }) => {
    const daemon = await openMain(page, { setup: { hook: "missing" } });
    await note(page).click();
    expect(await daemon.calls("show_settings")).toEqual([{ pane: "setup" }]);
  });

  test("it goes when the Settings window has put things right", async ({ page }) => {
    const daemon = await openMain(page, { setup: { skill: "missing", hook: "missing" } });
    await expect(note(page)).toHaveText("2 setup items");
    // What install_skill does in the other window: the fix, then the announcement.
    await daemon.setSetup({ skill: "current" });
    await daemon.emit("setup");
    await expect(note(page)).toHaveText("Hook not set up");
    await daemon.setSetup({ hook: "current" });
    await daemon.emit("setup");
    await expect(note(page)).toBeHidden();
  });

  test("it is checked again when the window gets the focus", async ({ page }) => {
    const daemon = await openMain(page);
    await expect(note(page)).toBeHidden();
    await daemon.setSetup({ daemon: "0.1.12", daemon_stale: true });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(note(page)).toHaveText("Background service needs a restart");
  });

  test("the note goes when the status can no longer be read", async ({ page }) => {
    const daemon = await openMain(page, { setup: { skill: "missing" } });
    await expect(note(page)).toBeVisible();
    await daemon.fail("setup_status", "cannot read the skill");
    await daemon.emit("setup");
    await expect(note(page)).toBeHidden();
  });
});

test.describe("connection", () => {
  test("it shows the terminal that has the keyboard", async ({ page }) => {
    await openMain(page, { sessions: [shell("a", { pid: 4242 }), shell("b", { pane_of: "a", pid: 4343 })] });
    await expect(page.locator("#state")).toHaveText("attached");
    await expect(page.locator("#dot")).toHaveAttribute("data-state", "attached");
    await expect(page.locator("#detail")).toHaveText("a · pid 4242");
    await cells(page).nth(1).click({ position: { x: 40, y: 80 } });
    await expect(page.locator("#detail")).toHaveText("b · pid 4343");
  });

  test("a session that was not running is started by showing it", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [claude("a", { running: false, pid: null, name: "asleep" })] });
    await expect(page.locator("#state")).toHaveText("attached");
    await expect(page.locator("#detail")).toHaveText("a · pid 4000");
    expect((await daemon.sessions())[0].running).toBe(true);
    await expect(page.locator("#sessions .session .head > .dot")).toHaveAttribute("data-state", "busy");
  });

  test("a service from another build is said to need a restart", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a")] });
    await daemon.send({ type: "outdated", daemon: 3, app: 5 });
    await expect(page.locator("#state")).toHaveText("outdated");
    await expect(page.locator("#detail")).toContainText("protocol 3, app 5");
    await expect(page.locator("#detail")).toContainText("Restart it from Settings > Setup");
  });

  test("an error from the daemon is shown until the terminal is attached again", async ({ page }) => {
    const daemon = await openMain(page);
    await expect(page.locator("#state")).toHaveText("idle");
    await daemon.send({ type: "error", message: "cannot start a shell in /nowhere" });
    await expect(page.locator("#detail")).toHaveText("cannot start a shell in /nowhere");
  });

  test("a session that cannot be started is reported", async ({ page }) => {
    const daemon = await openMain(page);
    await daemon.fail("create_session", "not connected");
    await page.locator("#new-empty").click();
    await expect(page.locator("#detail")).toHaveText("not connected");
    await expect(page.locator("#empty")).toBeVisible();
  });

  // BUG in the app, see `renderStatus` in src/main.ts: the status bar shows
  // `lastError` only while the terminal on screen is not attached. With a
  // terminal attached, which is the usual state, an error is set and never
  // seen: a new session or a split that could not be started (`newSession`,
  // `split`), and a link that could not be opened (`openLink`; there is a
  // test for that one in links.spec.ts).
  test.fail("a session that cannot be started is reported while a terminal is on screen", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a")] });
    await expect(page.locator("#state")).toHaveText("attached");
    await daemon.fail("create_session", "not connected");
    await page.keyboard.press(shortcut("t"));
    await expect.poll(() => daemon.calls("create_session")).toHaveLength(1);
    await expect(page.locator("#detail")).toContainText("not connected", { timeout: 1000 });
  });

  test("a split that cannot be started is forgotten", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a")] });
    await daemon.fail("create_session", "not connected");
    // Asked for below; a terminal that turns up later is put at the side as any other.
    await page.keyboard.press(shortcut("Shift+d"));
    await expect.poll(() => daemon.calls("create_session")).toHaveLength(1);
    await daemon.add(shell("x", { pane_of: "a" }));
    await expect(cells(page)).toHaveCount(2);
    const [a, x] = await cells(page).evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().y));
    expect(a).toBe(x);
  });

  test("when the daemon is lost the window says so, reconnects and attaches again", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a"), shell("b", { pane_of: "a" })] });
    await expect(page.locator("#state")).toHaveText("attached");
    expect(await daemon.calls("watch")).toHaveLength(1);
    expect(await daemon.calls("attach")).toHaveLength(2);

    await daemon.send({ type: "disconnected" });
    await expect(page.locator("#state")).toHaveText("connecting");
    await expect(page.locator("#detail")).toHaveText("lost the daemon, reconnecting");

    // It tries again by itself, about a second later.
    await expect(page.locator("#state")).toHaveText("attached");
    expect(await daemon.calls("watch")).toHaveLength(2);
    await expect.poll(async () => (await daemon.calls("attach")).map((c) => c.session)).toEqual(["a", "b", "a", "b"]);
    await expect(cells(page)).toHaveCount(2);
  });

  test("it keeps trying while the daemon cannot be reached", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a")] });
    await daemon.fail("watch", "cannot connect to the daemon");
    await daemon.send({ type: "disconnected" });
    await expect(page.locator("#detail")).toHaveText("cannot connect to the daemon");
    await expect(page.locator("#state")).toHaveText("connecting");
    await expect.poll(async () => (await daemon.calls("watch")).length, { timeout: 8000 }).toBeGreaterThanOrEqual(3);
    await daemon.fail("watch", null);
    await expect(page.locator("#state")).toHaveText("attached");
  });
});

test.describe("text size", () => {
  test("the zoom keys change it, within limits, and save it", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a")], settings: { fontSize: 31 } });
    const size = async () => (await daemon.savedSettings())?.fontSize;
    await page.keyboard.press(shortcut("Equal"));
    await expect.poll(size).toBe(32);
    await page.keyboard.press(shortcut("Equal"));
    await expect.poll(async () => (await daemon.calls("set_settings")).length).toBe(2);
    expect(await size()).toBe(32);
    await page.keyboard.press(shortcut("Minus"));
    await expect.poll(size).toBe(31);
    await page.keyboard.press(shortcut("Digit0"));
    await expect.poll(size).toBe(13);
    // The terminal is told its new size in characters.
    await expect.poll(async () => (await daemon.calls("pty_resize")).length).toBeGreaterThan(0);
  });

  test("a first run saves the settings it starts with, carrying over the old text size", async ({ page }) => {
    const daemon = await openMain(page, { storage: { "paddock.font-size": "17", "paddock.theme": "paddock-light" } });
    await expect.poll(() => daemon.savedSettings()).toMatchObject({ fontSize: 17, theme: "paddock-light" });
  });

  test("settings changed in the Settings window apply to the terminals at once", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a")], settings: {} });
    await expect(page.locator("#state")).toHaveText("attached");
    const before = (await daemon.calls("attach"))[0];
    await daemon.emit("settings", { fontSize: 26, theme: "paddock-light" });
    await expect
      .poll(async () => (await daemon.calls("pty_resize")).at(-1)?.cols as number | undefined)
      .toBeLessThan((before.cols as number) * 0.7);
    expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toBe("light");
    expect(await page.evaluate(() => localStorage.getItem("paddock.theme"))).toBe("paddock-light");
  });
});
