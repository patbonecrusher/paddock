//! Split terminals: however a session's terminals are split, closed, resized
//! or restored, together they cover the whole space for terminals.
//!
//! The bug behind these tests: the sides of a split are sized by flex weights,
//! and after splitting a terminal and closing its neighbours the weights left
//! over added up to less than 1, so the last terminal stopped short of the
//! window's edge.
import {
  boxes,
  cell,
  cells,
  claude,
  closePane,
  expect,
  expectFilled,
  openMain,
  savedLayouts,
  shell,
  shortcut,
  shownIds,
  splitPane,
  test,
  view,
} from "./harness";

const one = { sessions: [shell("a")] };

/** The width and height of the space for terminals. */
const area = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const r = document.getElementById("terminals")!.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });

test("a session's only terminal fills the window", async ({ page }) => {
  await openMain(page, one);
  await expect(cells(page)).toHaveCount(1);
  await expectFilled(page);
  const [only] = await boxes(page);
  expect(only).toMatchObject({ id: "a", x: 0, y: 0, ...(await area(page)) });
});

test("splitting right puts the new terminal beside the old one, at half the width", async ({ page }) => {
  const daemon = await openMain(page, { sessions: [shell("a", { cwd: "/home/user/projects/alpha" })] });
  const b = await splitPane(page, "a", "right");
  await expectFilled(page);
  expect(await shownIds(page)).toEqual(["a", b]);
  const [left, right] = await boxes(page);
  expect(left.y).toBe(right.y);
  expect(left.x).toBeLessThan(right.x);
  expect(Math.abs(left.width - right.width)).toBeLessThanOrEqual(1);
  // An extra terminal of the session, started where the split one is.
  expect(await daemon.calls("create_session")).toEqual([{ cwd: "/home/user/projects/alpha", paneOf: "a" }]);
  // Still one session in the sidebar, which says how many terminals it has.
  await expect(page.locator("#sessions .session")).toHaveCount(1);
  await expect(page.locator("#sessions .session .sub")).toContainText("2 terminals");
});

test("splitting down puts the new terminal below, at half the height", async ({ page }) => {
  await openMain(page, one);
  const b = await splitPane(page, "a", "down");
  await expectFilled(page);
  const [top, bottom] = await boxes(page);
  expect([top.id, bottom.id]).toEqual(["a", b]);
  expect(top.x).toBe(bottom.x);
  expect(top.y).toBeLessThan(bottom.y);
  expect(Math.abs(top.height - bottom.height)).toBeLessThanOrEqual(1);
});

test("the new terminal is attached, takes the keyboard and is detached when closed", async ({ page }) => {
  const daemon = await openMain(page, one);
  const b = await splitPane(page, "a", "right");
  await expect(cell(page, b)).toHaveClass(/focused/);
  await expect(cell(page, "a")).not.toHaveClass(/focused/);
  await expect.poll(async () => (await daemon.calls("attach")).map((c) => c.session)).toEqual(["a", b]);
  const attach = (await daemon.calls("attach"))[1];
  expect(attach.cols).toBeGreaterThan(10);
  expect(attach.rows).toBeGreaterThan(10);
  // Typing goes to the terminal that has the keyboard.
  await expect(page.locator("#state")).toHaveText("attached");
  await page.keyboard.type("ls");
  await expect.poll(() => daemon.calls("pty_write")).toEqual([
    { session: b, data: "l" },
    { session: b, data: "s" },
  ]);
  // The first terminal was made narrower, and said so.
  await expect.poll(async () => (await daemon.calls("pty_resize")).some((c) => c.session === "a")).toBe(true);

  await closePane(page, b);
  expect(await daemon.calls("close_session")).toEqual([{ session: b }]);
  await expect.poll(() => daemon.calls("detach")).toEqual([{ session: b }]);
  await expectFilled(page);
  await expect(view(page)).not.toHaveClass(/multi/);
});

test("the keyboard splits the terminal that has the focus", async ({ page }) => {
  const daemon = await openMain(page, one);
  await page.keyboard.press(shortcut("d"));
  await expect(cells(page)).toHaveCount(2);
  await page.keyboard.press(shortcut("Shift+d"));
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);
  // The second split halved the terminal the first one made.
  const [a, t1, t2] = await boxes(page);
  expect([a.id, t1.id, t2.id]).toEqual(["a", "t1", "t2"]);
  expect(t1.x).toBe(t2.x);
  expect(t2.y).toBeGreaterThan(t1.y);
  expect(Math.abs(a.height - (t1.height + t2.height))).toBeLessThanOrEqual(6);
  expect(await daemon.calls("create_session")).toHaveLength(2);
});

test("on Linux the split keys are Ctrl+Shift+D and Ctrl+Shift+Alt+D", async ({ page }) => {
  await openMain(page, { ...one, platform: "Linux x86_64" });
  await page.keyboard.press("Control+Shift+KeyD");
  await expect(cells(page)).toHaveCount(2);
  await page.keyboard.press("Control+Shift+Alt+KeyD");
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);
  const [, t1, t2] = await boxes(page);
  expect(t2.y).toBeGreaterThan(t1.y);
  await expect(cell(page, "a").locator('.tools button[title^="Split right"]')).toHaveAttribute(
    "title",
    "Split right (Ctrl+Shift+D)",
  );
});

// --- the regression: close terminals in every order ---------------------------

/** Splits the first terminal three times to the right: a, t3, t2, t1 with the
 *  widths 1/8, 1/8, 1/4, 1/2. */
async function fourInARow(page: import("@playwright/test").Page) {
  await openMain(page, one);
  for (let i = 0; i < 3; i++) {
    await splitPane(page, "a", "right");
    await expectFilled(page);
  }
  expect(await shownIds(page)).toEqual(["a", "t3", "t2", "t1"]);
}

test("splitting the same terminal three times halves it each time", async ({ page }) => {
  await fourInARow(page);
  const { width } = await area(page);
  const inner = width - 3 * 5;
  const widths = (await boxes(page)).map((b) => b.width / inner);
  expect(widths[0]).toBeCloseTo(1 / 8, 2);
  expect(widths[1]).toBeCloseTo(1 / 8, 2);
  expect(widths[2]).toBeCloseTo(1 / 4, 2);
  expect(widths[3]).toBeCloseTo(1 / 2, 2);
});

const orders = [
  // The wide ones first: what is left are the two narrowest. This is the
  // order that left a gap at the right edge.
  ["t1", "t2", "t3"],
  ["t1", "t2", "a"],
  ["t2", "t1", "t3"],
  ["t3", "t2", "t1"],
  ["t3", "t1", "t2"],
  ["t2", "t3", "t1"],
  // The session's first terminal goes first: another one takes its place.
  ["a", "t1", "t2"],
  ["a", "t3", "t2"],
  ["t1", "a", "t3"],
  ["t2", "t3", "a"],
];
for (const order of orders) {
  test(`four terminals in a row fill the window while closing ${order.join(", ")}`, async ({ page }) => {
    await fourInARow(page);
    let left = 4;
    for (const id of order) {
      await closePane(page, id);
      left--;
      await expectFilled(page);
      // The right edge in so many words, since that is where the gap was.
      const all = await boxes(page);
      expect(all).toHaveLength(left);
      const { width, height } = await area(page);
      expect(Math.max(...all.map((b) => b.x + b.width))).toBeCloseTo(width, 0);
      expect(all.reduce((sum, b) => sum + b.width, 0) + (left - 1) * 5).toBeCloseTo(width, 0);
      for (const b of all) expect(b.height).toBeCloseTo(height, 0);
    }
    // One session throughout, whichever terminal it ended up as.
    await expect(page.locator("#sessions .session")).toHaveCount(1);
    await expect(page.locator("#sessions .session")).toHaveClass(/active/);
    await expect(view(page)).not.toHaveClass(/multi/);
    expect(await savedLayouts(page)).toEqual({});
  });
}

test("four terminals in a column fill the window while they are closed", async ({ page }) => {
  await openMain(page, one);
  for (let i = 0; i < 3; i++) await splitPane(page, "a", "down");
  await expectFilled(page);
  for (const id of ["t1", "t2"]) {
    await closePane(page, id);
    await expectFilled(page);
    const all = await boxes(page);
    const { height } = await area(page);
    expect(Math.max(...all.map((b) => b.y + b.height))).toBeCloseTo(height, 0);
  }
  // The two that are left were the two quarters: they are halves now.
  const [top, bottom] = await boxes(page);
  expect(Math.abs(top.height - bottom.height)).toBeLessThanOrEqual(1);
});

test("splits inside splits fill the window through every step", async ({ page }) => {
  await openMain(page, one);
  // a | (t1 over (t2 | t3 | t4)), then a itself in three rows.
  const t1 = await splitPane(page, "a", "right");
  await expectFilled(page);
  const t2 = await splitPane(page, t1, "down");
  await expectFilled(page);
  const t3 = await splitPane(page, t2, "right");
  await expectFilled(page);
  const t4 = await splitPane(page, t3, "right");
  await expectFilled(page);
  const t5 = await splitPane(page, "a", "down");
  await expectFilled(page);
  const t6 = await splitPane(page, "a", "down");
  await expectFilled(page);
  expect(await shownIds(page)).toEqual(["a", t6, t5, t1, t2, t3, t4]);
  expect(await page.locator("#terminals > .view:not([hidden]) .split").count()).toBe(4);

  for (const id of [t3, t1, "a", t4, t6, t5]) {
    await closePane(page, id);
    await expectFilled(page);
  }
  expect(await shownIds(page)).toEqual([t2]);
  const [last] = await boxes(page);
  expect(last).toMatchObject({ x: 0, y: 0, ...(await area(page)) });
});

test("splitting again after closing keeps filling the window", async ({ page }) => {
  await fourInARow(page);
  await closePane(page, "t1");
  await closePane(page, "t2");
  await expectFilled(page);
  const t4 = await splitPane(page, "t3", "right");
  await expectFilled(page);
  const t5 = await splitPane(page, t4, "down");
  await expectFilled(page);
  await closePane(page, "a");
  await expectFilled(page);
  await closePane(page, "t3");
  await expectFilled(page);
  expect(await shownIds(page)).toEqual([t4, t5]);
});

// --- arrangements saved by an earlier run -------------------------------------

const pair = [shell("a"), shell("b", { pane_of: "a" })];
const row = (sizes: unknown[], kids: unknown[] = [{ leaf: "a" }, { leaf: "b" }]) => ({ dir: "row", kids, sizes });

test("a saved arrangement whose sizes add up to less than 1 is healed on load", async ({ page }) => {
  // What the old build left behind after splitting twice and closing the widest.
  await openMain(page, { sessions: pair, storage: { "paddock.layouts": JSON.stringify({ a: row([0.25, 0.25]) }) } });
  await expect(cells(page)).toHaveCount(2);
  await expectFilled(page);
  const [a, b] = await boxes(page);
  expect(Math.abs(a.width - b.width)).toBeLessThanOrEqual(1);
  expect(a.width + b.width + 5).toBeCloseTo((await area(page)).width, 0);
  // And saved healed, so it stays that way.
  expect(await savedLayouts(page)).toEqual({ a: row([1, 1]) });
});

test("healing keeps the proportions of the sides", async ({ page }) => {
  await openMain(page, { sessions: pair, storage: { "paddock.layouts": JSON.stringify({ a: row([0.5, 0.125]) }) } });
  await expectFilled(page);
  const [a, b] = await boxes(page);
  expect(a.width / b.width).toBeCloseTo(4, 1);
});

test("a saved arrangement is healed at every level", async ({ page }) => {
  const sessions = [...pair, shell("c", { pane_of: "a" }), shell("d", { pane_of: "a" })];
  const inner = { dir: "col", kids: [{ leaf: "b" }, { leaf: "c" }, { leaf: "d" }], sizes: [0.25, 0.125, 0.125] };
  await openMain(page, {
    sessions,
    storage: { "paddock.layouts": JSON.stringify({ a: row([0.5, 0.25], [{ leaf: "a" }, inner]) }) },
  });
  await expect(cells(page)).toHaveCount(4);
  await expectFilled(page);
  const [a, b, c, d] = await boxes(page);
  expect(a.width / b.width).toBeCloseTo(2, 1);
  expect(b.height / c.height).toBeCloseTo(2, 1);
  expect(c.height / d.height).toBeCloseTo(1, 1);
});

test("sizes that are no sizes at all are replaced", async ({ page }) => {
  const sessions = [...pair, shell("c", { pane_of: "a" })];
  const kids = [{ leaf: "a" }, { leaf: "b" }, { leaf: "c" }];
  await openMain(page, { sessions, storage: { "paddock.layouts": JSON.stringify({ a: row([0, -3, null], kids) }) } });
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);
  const widths = (await boxes(page)).map((b) => b.width);
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
});

test("a saved arrangement drops terminals that are gone and takes in new ones", async ({ page }) => {
  // "gone" was closed while the window was shut; "c" was opened from elsewhere.
  const sessions = [...pair, shell("c", { pane_of: "a" })];
  const kids = [{ leaf: "a" }, { leaf: "gone" }, { leaf: "b" }];
  await openMain(page, { sessions, storage: { "paddock.layouts": JSON.stringify({ a: row([0.5, 0.25, 0.25], kids) }) } });
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);
  expect(await shownIds(page)).toEqual(["a", "b", "c"]);
  // The newcomer gets a quarter at the side.
  const all = await boxes(page);
  expect(all[2].width / (await area(page)).width).toBeCloseTo(0.25, 1);
  expect(all[0].width / all[1].width).toBeCloseTo(2, 1);
});

test("an arrangement survives a reload of the window", async ({ page }) => {
  await openMain(page, one);
  const t1 = await splitPane(page, "a", "right");
  const t2 = await splitPane(page, t1, "down");
  await splitPane(page, t1, "down");
  await closePane(page, t2);
  await expectFilled(page);
  const before = await boxes(page);
  expect(before).toHaveLength(3);

  await page.reload();
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);
  expect(await boxes(page)).toEqual(before);
});

// --- dividers, zoom and what else moves the terminals -------------------------

test("dragging a divider resizes its two sides and nothing else", async ({ page }) => {
  await openMain(page, one);
  const t1 = await splitPane(page, "a", "right");
  await splitPane(page, t1, "right");
  await expectFilled(page);
  const before = await boxes(page);

  const gutter = view(page).locator(".gutter").first();
  const g = (await gutter.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2 + 120, g.y + 200, { steps: 6 });
  await page.mouse.up();

  await expectFilled(page);
  const after = await boxes(page);
  expect(after[0].width).toBeCloseTo(before[0].width + 120, 0);
  expect(after[1].width).toBeCloseTo(before[1].width - 120, 0);
  expect(after[2]).toEqual(before[2]);

  // It is kept: the same after a reload, and still filling after a close.
  await page.reload();
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);
  expect(await boxes(page)).toEqual(after);
  await closePane(page, t1);
  await expectFilled(page);
});

test("a divider cannot be dragged past the least width of a terminal", async ({ page }) => {
  await openMain(page, one);
  await splitPane(page, "a", "right");
  const g = (await view(page).locator(".gutter").boundingBox())!;
  await page.mouse.move(g.x + 2, g.y + 100);
  await page.mouse.down();
  await page.mouse.move(-500, g.y + 100, { steps: 4 });
  await page.mouse.up();
  await expectFilled(page);
  const [a] = await boxes(page);
  expect(a.width).toBeCloseTo(60, 0);
});

test("zoom lets one terminal fill the view and puts it back", async ({ page }) => {
  await openMain(page, one);
  const t1 = await splitPane(page, "a", "right");
  await splitPane(page, t1, "down");
  await expectFilled(page);
  const before = await boxes(page);

  await cell(page, t1).hover();
  await cell(page, t1).locator(".tools button.z").click();
  await expect(view(page)).toHaveClass(/zoomed/);
  await expect(cell(page, t1)).toHaveClass(/zoom/);
  const whole = await area(page);
  await expect
    .poll(async () => (await boxes(page)).find((b) => b.id === t1))
    .toMatchObject({ x: 0, y: 0, width: whole.width, height: whole.height });

  // The keyboard puts it back.
  await page.keyboard.press(shortcut("Shift+Enter"));
  await expect(view(page)).not.toHaveClass(/zoomed/);
  await expectFilled(page);
  expect(await boxes(page)).toEqual(before);
});

test("zoom ends when the zoomed terminal is split or closed", async ({ page }) => {
  await openMain(page, one);
  const t1 = await splitPane(page, "a", "right");
  await page.keyboard.press(shortcut("Shift+Enter"));
  await expect(cell(page, t1)).toHaveClass(/zoom/);
  // Splitting has to show the new terminal.
  await page.keyboard.press(shortcut("d"));
  await expect(cells(page)).toHaveCount(3);
  await expect(view(page)).not.toHaveClass(/zoomed/);
  await expectFilled(page);

  await page.keyboard.press(shortcut("Shift+Enter"));
  await expect(view(page)).toHaveClass(/zoomed/);
  const zoomed = await view(page).locator(".cell.zoom").getAttribute("data-id");
  await cell(page, zoomed!).locator(".tools button.x").click();
  await expect(cells(page)).toHaveCount(2);
  await expect(view(page)).not.toHaveClass(/zoomed/);
  await expectFilled(page);
});

test("closing a terminal with something running in it asks first", async ({ page }) => {
  const daemon = await openMain(page, { sessions: [shell("a"), claude("b", { pane_of: "a" })] });
  await expect(cells(page)).toHaveCount(2);
  const close = cell(page, "b").locator(".tools button.x");
  await cell(page, "b").hover();
  await close.click();
  await expect(close).toHaveText("close?");
  expect(await daemon.calls("close_session")).toEqual([]);
  await close.click();
  await expect(cells(page)).toHaveCount(1);
  expect(await daemon.calls("close_session")).toEqual([{ session: "b" }]);
  await expectFilled(page);
});

test("a terminal opened from elsewhere joins at the side, and one closed from elsewhere leaves", async ({ page }) => {
  const daemon = await openMain(page, one);
  await daemon.add(shell("x", { pane_of: "a" }));
  await expect(cells(page)).toHaveCount(2);
  await expectFilled(page);
  const [a, x] = await boxes(page);
  expect(a.width / x.width).toBeCloseTo(3, 1);

  await daemon.add(shell("y", { pane_of: "a" }));
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);

  await daemon.setSessions([shell("a"), shell("y", { pane_of: "a" })]);
  await expect(cells(page)).toHaveCount(2);
  await expectFilled(page);
  await daemon.setSessions([shell("a")]);
  await expect(cells(page)).toHaveCount(1);
  await expectFilled(page);
});

test("each session keeps its own arrangement", async ({ page }) => {
  await openMain(page, { sessions: [shell("a"), shell("b")] });
  await splitPane(page, "a", "right");
  await expectFilled(page);
  await page.locator("#sessions .session").nth(1).locator(".head").click();
  await expect(cells(page)).toHaveCount(1);
  await expectFilled(page);
  expect(await shownIds(page)).toEqual(["b"]);
  await splitPane(page, "b", "down");
  await expectFilled(page);

  await page.locator("#sessions .session").nth(0).locator(".head").click();
  await expectFilled(page);
  const [left, right] = await boxes(page);
  expect(left.id).toBe("a");
  expect(right.x).toBeGreaterThan(left.x);
});

test("the terminals follow the window when it is resized", async ({ page }) => {
  await openMain(page, one);
  const t1 = await splitPane(page, "a", "right");
  await splitPane(page, t1, "down");
  await expectFilled(page);
  await page.setViewportSize({ width: 900, height: 500 });
  await expectFilled(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await expectFilled(page);
});
