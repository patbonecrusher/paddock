//! Names and colours of terminals: given in the sidebar or on a terminal in a
//! split, kept by the daemon, and shown as a stripe on the row and a label
//! on the terminal.
import type { Locator, Page } from "@playwright/test";
import { ALPHA, cell, cells, claude, expect, openMain, shell, splitPane, test, view } from "./harness";

/** A session's row, by its id's place in the list. */
const rows = (page: Page) => page.locator("#sessions > li.session");
const title = (page: Page, nth = 0) => rows(page).nth(nth).locator(".head .title");
const field = (page: Page) => page.locator("#sessions .title input");
const menu = (page: Page) => page.locator("#menu");
const tag = (page: Page, id: string) => cell(page, id).locator(".tag");
const terminalHasKeyboard = (page: Page) => expect(page.locator(".cell.focused .xterm-helper-textarea")).toBeFocused();

const GREEN = "rgb(70, 163, 94)";
const PINK = "rgb(224, 96, 168)";

/** The colour of the stripe on a row, or "none" when it has none. */
const stripe = (row: Locator) =>
  row.evaluate((node) => {
    const style = getComputedStyle(node, "::before");
    return style.content === "none" ? "none" : style.backgroundColor;
  });

const one = { sessions: [shell("a", { cwd: ALPHA })] };

test.describe("renaming a session", () => {
  test("double-click, type, Enter: the name is sent to the daemon and shown", async ({ page }) => {
    const daemon = await openMain(page, one);
    await expect(page.locator("#state")).toHaveText("attached");
    await expect(title(page)).toHaveText("alpha");
    await title(page).dblclick();
    await expect(field(page)).toBeFocused();
    // No name of its own yet: the field is empty and says what it is called meanwhile.
    await expect(field(page)).toHaveValue("");
    await expect(field(page)).toHaveAttribute("placeholder", "alpha");
    await page.keyboard.type("  build logs ");
    await page.keyboard.press("Enter");

    await expect(field(page)).toHaveCount(0);
    await expect(title(page)).toHaveText("build logs");
    expect(await daemon.calls("describe_session")).toEqual([{ session: "a", name: "build logs", color: null }]);
    expect((await daemon.sessions())[0].name).toBe("build logs");
    await terminalHasKeyboard(page);
    // Neither the name nor the Enter that kept it was typed into the terminal.
    await page.waitForTimeout(250);
    expect(await daemon.calls("pty_write")).toEqual([]);
  });

  test("Esc cancels: nothing is sent, to the daemon or to the terminal", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "first" })] });
    await expect(page.locator("#state")).toHaveText("attached");
    await title(page).dblclick();
    // The name it has is there, selected: typing replaces it.
    await expect(field(page)).toHaveValue("first");
    await page.keyboard.type("Never mind 123");
    await page.keyboard.press("Escape");
    await expect(field(page)).toHaveCount(0);
    await expect(title(page)).toHaveText("first");
    await terminalHasKeyboard(page);
    await page.waitForTimeout(250);
    expect(await daemon.calls("describe_session")).toEqual([]);
    expect(await daemon.calls("pty_write")).toEqual([]);
    // The app's shortcuts stay out of it as well: no session was started.
    expect(await daemon.calls("create_session")).toEqual([]);
  });

  test("an empty name clears it, and the title is the folder again", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { cwd: ALPHA, branch: "main", name: "first" })] });
    await title(page).dblclick();
    await field(page).fill("   ");
    await page.keyboard.press("Enter");
    await expect(title(page)).toHaveText("alpha ⎇ main");
    expect(await daemon.calls("describe_session")).toEqual([{ session: "a", name: "", color: null }]);
    expect((await daemon.sessions())[0].name).toBeNull();
  });

  test("a session running Claude Code falls back on the conversation's name", async ({ page }) => {
    await openMain(page, { sessions: [claude("a", { name: "mine" }, { name: "fix the build" })] });
    await expect(title(page)).toHaveText("mine");
    await title(page).dblclick();
    await expect(field(page)).toHaveAttribute("placeholder", "fix the build");
    await field(page).fill("");
    await page.keyboard.press("Enter");
    await expect(title(page)).toHaveText("fix the build");
  });

  test("Enter without a change sends nothing", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "first" })] });
    await title(page).dblclick();
    await page.keyboard.press("Enter");
    await expect(field(page)).toHaveCount(0);
    await expect(title(page)).toHaveText("first");
    expect(await daemon.calls("describe_session")).toEqual([]);
  });

  test("clicking away keeps the name, and a name is at most 60 characters", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a"), shell("b", { name: "other" })] });
    await title(page).dblclick();
    await page.keyboard.type("x".repeat(70));
    await expect(field(page)).toHaveValue("x".repeat(60));
    await rows(page).nth(1).locator(".head").click();
    await expect(field(page)).toHaveCount(0);
    await expect(title(page)).toHaveText("x".repeat(60));
    expect(await daemon.calls("describe_session")).toEqual([{ session: "a", name: "x".repeat(60), color: null }]);
  });

  test("the list refreshing does not disturb a name being typed", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a"), shell("b", { name: "other" })] });
    await title(page).dblclick();
    await page.keyboard.type("Half a na");
    await daemon.update("b", { name: "renamed meanwhile" });
    await expect(title(page, 1)).toHaveText("renamed meanwhile");
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue("Half a na");
    // A click or a double-click in the field is not one on the row.
    await field(page).dblclick();
    await expect(field(page)).toBeFocused();
    await page.keyboard.press("End");
    await page.keyboard.type("me");
    await page.keyboard.press("Enter");
    await expect(title(page)).toHaveText("Half a name");
    expect(await daemon.calls("describe_session")).toHaveLength(1);
  });

  test("a rename that cannot be sent is said in the status bar", async ({ page }) => {
    const daemon = await openMain(page, one);
    await daemon.fail("describe_session", "not connected");
    await title(page).dblclick();
    await page.keyboard.type("lost");
    await page.keyboard.press("Enter");
    await expect(page.locator("#detail")).toHaveText("not connected");
    await expect(title(page)).toHaveText("alpha");
  });
});

test.describe("the menu of a session", () => {
  test("right-click opens it at the pointer; a swatch colours the row", async ({ page }) => {
    const daemon = await openMain(page, one);
    await expect(page.locator("#state")).toHaveText("attached");
    const head = rows(page).first().locator(".head");
    expect(await stripe(head)).toBe("none");
    const at = (await head.boundingBox())!;
    await head.click({ button: "right", position: { x: 40, y: 10 } });
    await expect(menu(page)).toBeVisible();
    const box = (await menu(page).boundingBox())!;
    expect(box.x).toBeCloseTo(at.x + 40, 0);
    expect(box.y).toBeCloseTo(at.y + 10, 0);
    await expect(menu(page).locator(".item")).toHaveText("Rename…");
    await expect(menu(page).locator(".swatch")).toHaveCount(9);
    await expect(menu(page).locator(".swatch.on")).toHaveAttribute("title", "No colour");

    await menu(page).locator('.swatch[title="Green"]').click();
    await expect(menu(page)).toHaveCount(0);
    await expect(rows(page).first()).toHaveAttribute("data-color", "green");
    expect(await stripe(head)).toBe(GREEN);
    expect(await daemon.calls("describe_session")).toEqual([{ session: "a", name: null, color: "green" }]);
    await terminalHasKeyboard(page);

    // The next time it is opened, the colour it has is the one marked.
    await head.click({ button: "right" });
    await expect(menu(page).locator(".swatch.on")).toHaveAttribute("title", "Green");
  });

  test("\"no colour\" takes the colour away and leaves the name", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "first", color: "pink" })] });
    const head = rows(page).first().locator(".head");
    expect(await stripe(head)).toBe(PINK);
    await head.click({ button: "right" });
    await menu(page).locator('.swatch[title="No colour"]').click();
    await expect(rows(page).first()).not.toHaveAttribute("data-color");
    expect(await stripe(head)).toBe("none");
    expect(await daemon.calls("describe_session")).toEqual([{ session: "a", name: null, color: "" }]);
    expect(await daemon.sessions()).toMatchObject([{ name: "first", color: null }]);
    await expect(title(page)).toHaveText("first");
  });

  test("Esc closes it without reaching the terminal, and so does a click elsewhere", async ({ page }) => {
    const daemon = await openMain(page, one);
    await expect(page.locator("#state")).toHaveText("attached");
    const head = rows(page).first().locator(".head");
    await head.click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await terminalHasKeyboard(page);
    await page.waitForTimeout(250);
    expect(await daemon.calls("pty_write")).toEqual([]);

    await head.click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.locator("#status").click();
    await expect(menu(page)).toHaveCount(0);
    await terminalHasKeyboard(page);
    expect(await daemon.calls("describe_session")).toEqual([]);
  });

  test("a second right-click moves it to the other session", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a"), shell("b", { color: "pink" })] });
    await rows(page).nth(0).locator(".head").click({ button: "right" });
    await expect(menu(page).locator(".swatch.on")).toHaveAttribute("title", "No colour");
    // Where the open menu does not cover the row.
    await rows(page).nth(1).locator(".head").click({ button: "right", position: { x: 10, y: 10 } });
    await expect(menu(page)).toHaveCount(1);
    await expect(menu(page).locator(".swatch.on")).toHaveAttribute("title", "Pink");
    await menu(page).locator('.swatch[title="Blue"]').click();
    expect(await daemon.calls("describe_session")).toEqual([{ session: "b", name: null, color: "blue" }]);
  });

  test("\"Rename…\" turns the title into a field", async ({ page }) => {
    const daemon = await openMain(page, one);
    await expect(page.locator("#state")).toHaveText("attached");
    await rows(page).first().locator(".head").click({ button: "right" });
    await menu(page).locator(".item").click();
    await expect(menu(page)).toHaveCount(0);
    await expect(field(page)).toBeFocused();
    await page.keyboard.type("from the menu");
    await page.keyboard.press("Enter");
    await expect(title(page)).toHaveText("from the menu");
    expect(await daemon.calls("describe_session")).toEqual([{ session: "a", name: "from the menu", color: null }]);
    await terminalHasKeyboard(page);
    await page.waitForTimeout(250);
    expect(await daemon.calls("pty_write")).toEqual([]);
  });

  test("with a larger interface it is larger, still at the pointer and inside the window", async ({ page }) => {
    const daemon = await openMain(page, one);
    const head = rows(page).first().locator(".head");
    await head.click({ button: "right", position: { x: 40, y: 10 } });
    const small = (await menu(page).boundingBox())!;
    await page.keyboard.press("Escape");

    await daemon.emit("settings", { uiFontSize: 18 });
    // Within a pixel: borders are rounded to whole pixels.
    await expect.poll(async () => Math.abs((await page.locator("#sidebar").boundingBox())!.width - 375) <= 1).toBe(true);
    const at = (await head.boundingBox())!;
    await head.click({ button: "right", position: { x: 60, y: 15 } });
    const large = (await menu(page).boundingBox())!;
    expect(large.x).toBeCloseTo(at.x + 60, 0);
    expect(large.y).toBeCloseTo(at.y + 15, 0);
    expect(large.width / small.width).toBeCloseTo(1.5, 1);
    expect(large.height / small.height).toBeCloseTo(1.5, 1);
    await page.keyboard.press("Escape");

    // Opened where it would reach past the window's edges, it is moved in to fit.
    await page.setViewportSize({ width: 420, height: 110 });
    await head.click({ button: "right", position: { x: 340, y: 10 } });
    await expect(menu(page)).toBeVisible();
    const fitted = (await menu(page).boundingBox())!;
    const size = page.viewportSize()!;
    expect(fitted.x + fitted.width).toBeLessThanOrEqual(size.width - 4);
    expect(fitted.x).toBeGreaterThanOrEqual(4);
    expect(fitted.y + fitted.height).toBeLessThanOrEqual(size.height - 4);
  });
});

test.describe("the label on a terminal", () => {
  const named = { sessions: [shell("a", { name: "server", color: "green" })] };

  test("a session with one terminal shows none", async ({ page }) => {
    await openMain(page, named);
    await expect(cells(page)).toHaveCount(1);
    await expect(tag(page, "a")).toBeHidden();
  });

  test("in a split, each terminal shows its name and colour, or nothing", async ({ page }) => {
    await openMain(page, named);
    const b = await splitPane(page, "a", "right");
    await expect(tag(page, "a").locator(".name")).toBeVisible();
    await expect(tag(page, "a").locator(".name")).toHaveText("server");
    await expect(tag(page, "a")).toHaveCSS("border-top-color", GREEN);
    await expect(tag(page, "a").locator(".name")).toHaveCSS("color", GREEN);
    // The label hangs from the top edge of its terminal, in the right corner.
    await page.mouse.move(5, 5);
    const box = (await cell(page, "a").boundingBox())!;
    const right = (b: { x: number; width: number }) => b.x + b.width;
    const label = () => tag(page, "a").locator(".name").boundingBox().then((b) => b!);
    const rest = await label();
    expect(rest.y - box.y).toBeLessThanOrEqual(4);
    expect(rest.height).toBeLessThan(20);
    expect(right(box) - right(rest)).toBeGreaterThan(0);
    expect(right(box) - right(rest)).toBeLessThan(30);
    // The terminal's buttons come up in that corner: the label steps aside for them.
    await cell(page, "a").hover();
    const tools = (await cell(page, "a").locator(".tools").boundingBox())!;
    await expect.poll(async () => right(await label())).toBeLessThanOrEqual(tools.x);
    expect((await label()).x).toBeGreaterThan(box.x);

    // The new terminal has neither: nothing is drawn while the pointer is elsewhere.
    await cell(page, "a").hover();
    await expect(tag(page, b)).toHaveClass(/bare/);
    await expect(tag(page, b).locator(".name")).toBeHidden();
    await expect(tag(page, b)).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  });

  test("it follows the session list without the terminals being rebuilt", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a"), shell("t", { pane_of: "a" })] });
    await expect(cells(page)).toHaveCount(2);
    await page.mouse.move(5, 5);
    await expect(tag(page, "t").locator(".name")).toBeHidden();
    await cell(page, "t").evaluate((node) => ((node as HTMLElement & { mark?: string }).mark = "same"));

    await daemon.update("t", { name: "tests" });
    await expect(tag(page, "t").locator(".name")).toHaveText("tests");
    await expect(tag(page, "t").locator(".name")).toBeVisible();
    await expect(tag(page, "t")).not.toHaveAttribute("data-color");
    await daemon.update("t", { color: "pink" });
    await expect(tag(page, "t")).toHaveCSS("border-top-color", PINK);
    await daemon.update("t", { name: "unit tests" });
    await expect(tag(page, "t").locator(".name")).toHaveText("unit tests");
    // A colour alone still shows something to point at.
    await daemon.update("t", { name: null });
    await expect(tag(page, "t").locator(".name")).toBeVisible();
    await expect(tag(page, "t")).not.toHaveClass(/bare/);
    await daemon.update("t", { color: null });
    await expect(tag(page, "t").locator(".name")).toBeHidden();
    await expect(tag(page, "t")).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");

    expect(await cell(page, "t").evaluate((node) => (node as HTMLElement & { mark?: string }).mark)).toBe("same");
  });

  test("a zoomed terminal shows its own label and not those of the terminals under it", async ({ page }) => {
    await openMain(page, { sessions: [shell("a", { name: "server" }), shell("t", { pane_of: "a", name: "tests" })] });
    await cell(page, "t").hover();
    await cell(page, "t").locator(".tools button.z").click();
    await expect(view(page)).toHaveClass(/zoomed/);
    await expect(tag(page, "t").locator(".name")).toBeVisible();
    await expect(tag(page, "a")).toBeHidden();
    await cell(page, "t").locator(".tools button.z").click();
    await expect(tag(page, "a").locator(".name")).toBeVisible();
  });

  test("a colour the app does not know is not drawn", async ({ page }) => {
    await openMain(page, { sessions: [shell("a", { color: "mauve" }), shell("t", { pane_of: "a", color: "green" })] });
    await expect(tag(page, "t")).toHaveAttribute("data-color", "green");
    await expect(tag(page, "a")).not.toHaveAttribute("data-color");
    await expect(rows(page).first()).not.toHaveAttribute("data-color");
  });

  test("the label is larger with a larger interface, and the terminals stay as they are", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "server" }), shell("t", { pane_of: "a" })] });
    const label = tag(page, "a").locator(".name");
    const before = (await label.boundingBox())!;
    await daemon.emit("settings", { uiFontSize: 18 });
    await expect.poll(async () => (await label.boundingBox())!.height / before.height).toBeCloseTo(1.5, 1);
  });
});

test.describe("a terminal of a split", () => {
  const split = { sessions: [shell("a", { name: "main" }), shell("t", { pane_of: "a" })] };

  test("the handle that comes up under the pointer opens the menu; a swatch colours the terminal", async ({ page }) => {
    const daemon = await openMain(page, split);
    await expect(page.locator("#state")).toHaveText("attached");
    await cell(page, "t").hover();
    const handle = tag(page, "t").locator(".name");
    await expect(handle).toBeVisible();
    await handle.click();
    await expect(menu(page)).toBeVisible();
    await menu(page).locator('.swatch[title="Pink"]').click();
    await expect(tag(page, "t")).toHaveCSS("border-top-color", PINK);
    expect(await daemon.calls("describe_session")).toEqual([{ session: "t", name: null, color: "pink" }]);
    // The session's own row is not coloured by one of its terminals.
    await expect(rows(page).first()).not.toHaveAttribute("data-color");
    // The keyboard is in the terminal that was coloured.
    await expect(cell(page, "t")).toHaveClass(/focused/);
    await terminalHasKeyboard(page);
  });

  test("right-click on its label, \"Rename…\": the name is typed on the terminal itself", async ({ page }) => {
    const daemon = await openMain(page, split);
    await expect(page.locator("#state")).toHaveText("attached");
    await cell(page, "t").hover();
    await tag(page, "t").locator(".name").click({ button: "right" });
    await menu(page).locator(".item").click();
    const input = tag(page, "t").locator("input");
    await expect(input).toBeFocused();
    // The pointer going elsewhere does not hide a name being typed.
    await page.mouse.move(5, 5);
    await expect(input).toBeVisible();
    await page.keyboard.type("tests");
    await page.keyboard.press("Enter");
    await expect(input).toHaveCount(0);
    await expect(tag(page, "t").locator(".name")).toHaveText("tests");
    expect(await daemon.calls("describe_session")).toEqual([{ session: "t", name: "tests", color: null }]);
    await terminalHasKeyboard(page);
    await page.waitForTimeout(250);
    expect(await daemon.calls("pty_write")).toEqual([]);
    // The session keeps its own name.
    await expect(title(page)).toHaveText("main");
  });

  test("double-click on a label renames; Esc cancels and an empty name clears", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a"), shell("t", { pane_of: "a", name: "tests" })] });
    await expect(page.locator("#state")).toHaveText("attached");
    const label = tag(page, "t").locator(".name");
    await label.dblclick();
    const input = tag(page, "t").locator("input");
    await expect(input).toHaveValue("tests");
    await page.keyboard.type("nothing");
    await page.keyboard.press("Escape");
    await expect(label).toHaveText("tests");
    expect(await daemon.calls("describe_session")).toEqual([]);

    await label.dblclick();
    await input.fill("");
    await page.keyboard.press("Enter");
    expect(await daemon.calls("describe_session")).toEqual([{ session: "t", name: "", color: null }]);
    await expect(tag(page, "t")).toHaveClass(/bare/);
    await page.waitForTimeout(250);
    expect(await daemon.calls("pty_write")).toEqual([]);
  });

  test("its row in the sidebar is renamed and coloured like a session's", async ({ page }) => {
    const daemon = await openMain(page, {
      sessions: [shell("a", { name: "main" }), claude("t", { pane_of: "a" }, { name: "side claude" })],
    });
    const term = rows(page).first().locator(".agent.term");
    await expect(term.locator(".title")).toHaveText("side claude");
    expect(await stripe(term)).toBe("none");

    await term.locator(".title").dblclick();
    const input = term.locator(".title input");
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("placeholder", "side claude");
    await page.keyboard.type("reviewer");
    await page.keyboard.press("Enter");
    await expect(term.locator(".title")).toHaveText("reviewer");
    // The same name is on the terminal.
    await expect(tag(page, "t").locator(".name")).toHaveText("reviewer");

    await term.click({ button: "right" });
    await menu(page).locator('.swatch[title="Green"]').click();
    await expect(term).toHaveAttribute("data-color", "green");
    expect(await stripe(term)).toBe(GREEN);
    await expect(tag(page, "t")).toHaveCSS("border-top-color", GREEN);
    await expect(rows(page).first()).not.toHaveAttribute("data-color");
    expect(await daemon.calls("describe_session")).toEqual([
      { session: "t", name: "reviewer", color: null },
      { session: "t", name: null, color: "green" },
    ]);

    // Cleared, it is called what Claude Code calls the conversation again.
    await term.locator(".title").dblclick();
    await input.fill("");
    await page.keyboard.press("Enter");
    await expect(term.locator(".title")).toHaveText("side claude");
  });

  test("a terminal closed while its menu is open: choosing changes nothing and breaks nothing", async ({ page }) => {
    const daemon = await openMain(page, split);
    await cell(page, "t").hover();
    await tag(page, "t").locator(".name").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await daemon.setSessions([shell("a", { name: "main" })]);
    await expect(cells(page)).toHaveCount(1);
    await menu(page).locator('.swatch[title="Green"]').click();
    await expect(menu(page)).toHaveCount(0);
    // The daemon's refusal is an event; the window carries on.
    await expect(view(page)).not.toHaveClass(/multi/);
    await expect(title(page)).toHaveText("main");
  });
});
