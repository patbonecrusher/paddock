//! Moving terminals within a session: dragged by the grip onto another
//! terminal, or swapped with a neighbour from the keyboard. Wherever they
//! go, they are the same terminals afterwards and together still cover the
//! whole space for terminals.
import type { Page } from "@playwright/test";
import {
  boxes,
  cell,
  cells,
  closePane,
  expect,
  expectFilled,
  openMain,
  savedLayouts,
  shell,
  shownIds,
  splitPane,
  test,
  view,
  type Box,
  type Daemon,
} from "./harness";

type Zone = "left" | "right" | "top" | "bottom" | "center";
type Tree = { leaf: string } | { dir: "row" | "col"; kids: Tree[]; sizes: number[] };

const GUTTER = 5;
const leaf = (id: string): Tree => ({ leaf: id });
const kid = (k: Tree | string): Tree => (typeof k === "string" ? leaf(k) : k);
const row = (kids: (Tree | string)[], sizes = kids.map(() => 1)): Tree => ({ dir: "row", kids: kids.map(kid), sizes });
const col = (kids: (Tree | string)[], sizes = kids.map(() => 1)): Tree => ({ dir: "col", kids: kids.map(kid), sizes });

const ids = (tree: Tree): string[] => ("leaf" in tree ? [tree.leaf] : tree.kids.flatMap(ids));

/** Opens the window on session "a" with its terminals arranged as `tree`. */
async function openWith(page: Page, tree: Tree, platform?: string): Promise<Daemon> {
  const sessions = ids(tree)
    .sort()
    .map((id) => shell(id, id === "a" ? {} : { pane_of: "a" }));
  const daemon = await openMain(page, {
    sessions,
    storage: { "paddock.layouts": JSON.stringify({ a: tree }) },
    ...(platform ? { platform } : {}),
  });
  await expect(cells(page)).toHaveCount(sessions.length);
  await expectFilled(page);
  return daemon;
}

const SPOT: Record<Zone, [number, number]> = {
  left: [0.1, 0.5],
  right: [0.9, 0.5],
  top: [0.5, 0.1],
  bottom: [0.5, 0.9],
  center: [0.5, 0.5],
};

/** Presses on the grip of terminal `id` and holds. */
async function grab(page: Page, id: string) {
  await cell(page, id).hover();
  const grip = cell(page, id).locator(".tools button.grip");
  await expect(grip).toBeVisible();
  const g = (await grip.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
}

/** Takes the held pointer over a part of terminal `target`. */
async function over(page: Page, target: string, zone: Zone) {
  const t = (await cell(page, target).boundingBox())!;
  const [fx, fy] = SPOT[zone];
  await page.mouse.move(t.x + t.width * fx, t.y + t.height * fy, { steps: 5 });
}

/** Drags terminal `id` by its grip and drops it on a part of `target`. */
async function drag(page: Page, id: string, target: string, zone: Zone) {
  await grab(page, id);
  await over(page, target, zone);
  await page.mouse.up();
  await expect(view(page)).not.toHaveClass(/moving/);
}

/** Every split has two sides or more and sizes that average 1. */
function expectTidy(tree: Tree) {
  if ("leaf" in tree) return;
  expect(tree.kids.length).toBeGreaterThanOrEqual(2);
  expect(tree.sizes).toHaveLength(tree.kids.length);
  expect(tree.sizes.reduce((sum, size) => sum + size, 0)).toBeCloseTo(tree.kids.length, 6);
  tree.kids.forEach(expectTidy);
}

/** The saved arrangement of session "a", checked for being well formed. */
async function saved(page: Page): Promise<Tree> {
  const all = (await savedLayouts(page)) as Record<string, Tree>;
  expect(Object.keys(all)).toEqual(["a"]);
  expectTidy(all.a);
  return all.a;
}

const box = async (page: Page, id: string): Promise<Box> => (await boxes(page)).find((b) => b.id === id)!;

/** Terminal `id` is right against the given side of `target`, along all of it. */
async function expectBeside(page: Page, id: string, target: string, zone: Exclude<Zone, "center">) {
  const m = await box(page, id);
  const t = await box(page, target);
  if (zone === "left" || zone === "right") {
    expect(m.y).toBeCloseTo(t.y, 0);
    expect(m.height).toBeCloseTo(t.height, 0);
    if (zone === "left") expect(m.x + m.width + GUTTER).toBeCloseTo(t.x, 0);
    else expect(t.x + t.width + GUTTER).toBeCloseTo(m.x, 0);
  } else {
    expect(m.x).toBeCloseTo(t.x, 0);
    expect(m.width).toBeCloseTo(t.width, 0);
    if (zone === "top") expect(m.y + m.height + GUTTER).toBeCloseTo(t.y, 0);
    else expect(t.y + t.height + GUTTER).toBeCloseTo(m.y, 0);
  }
}

/** Marks every terminal's own element, to tell later whether it is the same one. */
async function tagPanes(page: Page) {
  await page.evaluate(() => {
    for (const cell of document.querySelectorAll<HTMLElement>("#terminals .cell")) {
      (cell.querySelector(".pane") as unknown as { tag: string }).tag = cell.dataset.id!;
    }
  });
}

/** The marks found in each cell now, by the cell's terminal. */
function paneTags(page: Page): Promise<Record<string, string | null>> {
  return page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll<HTMLElement>("#terminals .cell")].map((cell) => [
        cell.dataset.id!,
        (cell.querySelector(".pane") as unknown as { tag?: string }).tag ?? null,
      ]),
    ),
  );
}

// --- dropping on an edge ----------------------------------------------------------

const two = row(["a", "b"]);
const three = row(["a", "b", "c"]);
const nested = row(["a", col(["b", "c"])]);

const edgeMoves: { name: string; from: Tree; move: [string, string, Exclude<Zone, "center">]; to: Tree }[] = [
  // Two side by side.
  { name: "two: a to the right of b", from: two, move: ["a", "b", "right"], to: row(["b", "a"]) },
  { name: "two: b to the left of a", from: two, move: ["b", "a", "left"], to: row(["b", "a"]) },
  { name: "two: a above b", from: two, move: ["a", "b", "top"], to: col(["a", "b"]) },
  { name: "two: a below b", from: two, move: ["a", "b", "bottom"], to: col(["b", "a"]) },
  // Three in a row. The one that moves takes half of the one it lands on.
  { name: "three: c to the left of a", from: three, move: ["c", "a", "left"], to: row(["c", "a", "b"], [0.75, 0.75, 1.5]) },
  { name: "three: a to the right of c", from: three, move: ["a", "c", "right"], to: row(["b", "c", "a"], [1.5, 0.75, 0.75]) },
  { name: "three: a to the right of b", from: three, move: ["a", "b", "right"], to: row(["b", "a", "c"], [0.75, 0.75, 1.5]) },
  { name: "three: a above b", from: three, move: ["a", "b", "top"], to: row([col(["a", "b"]), "c"]) },
  { name: "three: c below a", from: three, move: ["c", "a", "bottom"], to: row([col(["a", "c"]), "b"]) },
  // One beside two stacked. Taking one out of the stack folds the stack away.
  { name: "nested: c to the left of a", from: nested, move: ["c", "a", "left"], to: row(["c", "a", "b"], [0.75, 0.75, 1.5]) },
  { name: "nested: c to the right of b", from: nested, move: ["c", "b", "right"], to: row(["a", "b", "c"], [1.5, 0.75, 0.75]) },
  { name: "nested: a above c", from: nested, move: ["a", "c", "top"], to: col(["b", "a", "c"], [1.5, 0.75, 0.75]) },
  { name: "nested: a below c", from: nested, move: ["a", "c", "bottom"], to: col(["b", "c", "a"], [1.5, 0.75, 0.75]) },
  { name: "nested: a to the right of b", from: nested, move: ["a", "b", "right"], to: col([row(["b", "a"]), "c"]) },
  // With b out of the stack, c is beside a, and b goes between them.
  { name: "nested: b to the left of c", from: nested, move: ["b", "c", "left"], to: row(["a", "b", "c"], [1.5, 0.75, 0.75]) },
  { name: "nested: b above a", from: nested, move: ["b", "a", "top"], to: row([col(["b", "a"]), "c"]) },
];

for (const { name, from, move, to } of edgeMoves) {
  test(`dropping on an edge, ${name}`, async ({ page }) => {
    await openWith(page, from);
    const [id, target, zone] = move;
    await drag(page, id, target, zone);
    await expect.poll(() => saved(page)).toEqual(to);
    await expectFilled(page);
    expect(await shownIds(page)).toEqual(ids(to));
    await expectBeside(page, id, target, zone);
    // The one that moved has the keyboard.
    await expect(cell(page, id)).toHaveClass(/focused/);
    await expect(view(page).locator(".cell.focused")).toHaveCount(1);
  });
}

test("a split that already has the direction takes the moved terminal in; another is made otherwise", async ({ page }) => {
  await openWith(page, row(["a", col(["b", "c", "d"])]));
  // Into the column, between two of its three.
  await drag(page, "a", "c", "top");
  await expect.poll(() => saved(page)).toEqual(col(["b", "a", "c", "d"], [4 / 3, 2 / 3, 2 / 3, 4 / 3]));
  await expectFilled(page);
  // Sideways in a column: only the target is split.
  await drag(page, "d", "b", "right");
  await expect.poll(() => saved(page)).toEqual(col([row(["b", "d"]), "a", "c"], [1.5, 0.75, 0.75]));
  await expectFilled(page);
  await expectBeside(page, "d", "b", "right");
});

// --- dropping on the centre -------------------------------------------------------

test("dropping on the centre swaps two terminals, and the sizes stay with the places", async ({ page }) => {
  await openWith(page, row(["a", "b"], [1.5, 0.5]));
  const before = await boxes(page);
  await drag(page, "a", "b", "center");
  await expect.poll(() => saved(page)).toEqual(row(["b", "a"], [1.5, 0.5]));
  await expectFilled(page);
  const after = await boxes(page);
  expect(after.map((b) => b.id)).toEqual(["b", "a"]);
  expect(after.map(({ id: _, ...where }) => where)).toEqual(before.map(({ id: _, ...where }) => where));
  await expect(cell(page, "a")).toHaveClass(/focused/);
});

const swaps: { name: string; from: Tree; pair: [string, string]; to: Tree }[] = [
  { name: "the ends of three in a row", from: row(["a", "b", "c"], [1.5, 1, 0.5]), pair: ["a", "c"], to: row(["c", "b", "a"], [1.5, 1, 0.5]) },
  { name: "neighbours of three in a row", from: three, pair: ["b", "a"], to: row(["b", "a", "c"]) },
  { name: "across the levels of a nested split", from: nested, pair: ["a", "c"], to: row(["c", col(["b", "a"])]) },
  { name: "the two of a nested stack", from: row(["a", col(["b", "c"], [0.5, 1.5])]), pair: ["c", "b"], to: row(["a", col(["c", "b"], [0.5, 1.5])]) },
];

for (const { name, from, pair, to } of swaps) {
  test(`dropping on the centre swaps ${name}`, async ({ page }) => {
    await openWith(page, from);
    const before = await boxes(page);
    await drag(page, pair[0], pair[1], "center");
    await expect.poll(() => saved(page)).toEqual(to);
    await expectFilled(page);
    // The same places, with the two terminals exchanged.
    const places = (list: Box[]) => list.map(({ id: _, ...where }) => where);
    const after = await boxes(page);
    expect(places(after)).toEqual(places(before));
    expect(await box(page, pair[0])).toMatchObject(places([before.find((b) => b.id === pair[1])!])[0]);
    expect(await box(page, pair[1])).toMatchObject(places([before.find((b) => b.id === pair[0])!])[0]);
    await expect(cell(page, pair[0])).toHaveClass(/focused/);
  });
}

// --- while dragging ---------------------------------------------------------------

test("the terminal under the pointer shows where the dragged one would land", async ({ page }) => {
  await openWith(page, nested);
  await grab(page, "a");
  await expect(view(page)).toHaveClass(/moving/);
  await expect(cell(page, "a")).toHaveClass(/moved/);
  // Not on itself.
  await over(page, "a", "center");
  await expect(page.locator(".drop")).toHaveCount(0);

  const t = (await cell(page, "b").boundingBox())!;
  const half: Record<Zone, { x: number; y: number; width: number; height: number }> = {
    left: { x: t.x, y: t.y, width: t.width / 2, height: t.height },
    right: { x: t.x + t.width / 2, y: t.y, width: t.width / 2, height: t.height },
    top: { x: t.x, y: t.y, width: t.width, height: t.height / 2 },
    bottom: { x: t.x, y: t.y + t.height / 2, width: t.width, height: t.height / 2 },
    center: t,
  };
  for (const zone of ["left", "right", "top", "bottom", "center"] as const) {
    await over(page, "b", zone);
    const mark = cell(page, "b").locator(".drop");
    await expect(mark).toHaveAttribute("data-zone", zone);
    await expect(page.locator(".drop")).toHaveCount(1);
    const m = (await mark.boundingBox())!;
    for (const side of ["x", "y", "width", "height"] as const) expect(m[side]).toBeCloseTo(half[zone][side], 0);
  }
  // It follows the pointer to another terminal, and goes when there is none under it.
  await over(page, "c", "left");
  await expect(cell(page, "c").locator(".drop")).toHaveAttribute("data-zone", "left");
  await expect(page.locator(".drop")).toHaveCount(1);
  await page.mouse.move(20, 300, { steps: 3 });
  await expect(page.locator(".drop")).toHaveCount(0);
  await page.mouse.up();
  await expect(view(page)).not.toHaveClass(/moving/);
  await expect(view(page).locator(".cell.moved")).toHaveCount(0);
  expect(await saved(page)).toEqual(nested);
});

test("the mark is in the terminal area, which the interface's text size does not scale", async ({ page }) => {
  await openWith(page, two);
  await grab(page, "a");
  await over(page, "b", "right");
  expect(await page.locator(".drop").evaluate((mark) => !!mark.closest("#terminals") && !mark.closest("#sidebar, #status, #feed, dialog"))).toBe(true);
  await page.mouse.up();
});

test("a program that asked for the mouse hears nothing of a drag over its terminal", async ({ page }) => {
  const daemon = await openWith(page, two);
  await expect(page.locator("#state")).toHaveText("attached");
  // Every movement of the pointer, as Claude Code and others ask for.
  await daemon.output("b", "\x1b[?1003h\x1b[?1006h");
  const t = (await cell(page, "b").boundingBox())!;
  const mouse = async () => (await daemon.calls("pty_write")).filter((c) => String(c.data).startsWith("\x1b[<"));
  // It does hear of the pointer otherwise.
  await expect(async () => {
    await page.mouse.move(t.x + 60, t.y + 200);
    await page.mouse.move(t.x + 160, t.y + 260, { steps: 4 });
    expect((await mouse()).length).toBeGreaterThan(0);
  }).toPass();
  await page.mouse.move(t.x - 100, t.y + 200);
  const heard = (await mouse()).length;

  await grab(page, "a");
  await over(page, "b", "center");
  await over(page, "b", "bottom");
  await over(page, "b", "left");
  await page.mouse.move(20, 300, { steps: 3 });
  await page.mouse.up();
  await expect(view(page)).not.toHaveClass(/moving/);
  expect((await mouse()).filter((c) => c.session === "b")).toHaveLength(heard);
  expect(await page.evaluate(() => String(window.getSelection()))).toBe("");
});

// --- drags that change nothing ----------------------------------------------------

test("Esc ends a drag with nothing moved, and the terminal does not get the Esc", async ({ page }) => {
  const daemon = await openWith(page, nested);
  await expect(page.locator("#state")).toHaveText("attached");
  const before = await boxes(page);
  await grab(page, "a");
  await over(page, "b", "left");
  await expect(page.locator(".drop")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".drop")).toHaveCount(0);
  await expect(view(page)).not.toHaveClass(/moving/);
  // Letting go afterwards, still over the other terminal, drops nothing.
  await page.mouse.up();
  await expectFilled(page);
  expect(await saved(page)).toEqual(nested);
  expect(await boxes(page)).toEqual(before);
  expect(await daemon.calls("pty_write")).toEqual([]);
  // Esc is the terminal's again once the drag is over.
  await page.keyboard.press("Escape");
  await expect.poll(() => daemon.calls("pty_write")).toEqual([{ session: "a", data: "\x1b" }]);
});

test("dropping a terminal on itself moves nothing", async ({ page }) => {
  await openWith(page, nested);
  const before = await boxes(page);
  for (const zone of ["left", "bottom", "center"] as const) {
    await drag(page, "b", "b", zone);
    expect(await saved(page)).toEqual(nested);
  }
  // A press on the grip with no movement at all.
  await grab(page, "c");
  await page.mouse.up();
  await expect(view(page)).not.toHaveClass(/moving/);
  expect(await saved(page)).toEqual(nested);
  expect(await boxes(page)).toEqual(before);
  await expectFilled(page);
});

test("dropping outside the terminals, or on a divider, moves nothing", async ({ page }) => {
  await openWith(page, nested);
  const before = await boxes(page);
  // On the sidebar.
  await grab(page, "b");
  await over(page, "a", "left");
  await page.mouse.move(20, 300, { steps: 3 });
  await page.mouse.up();
  await expect(view(page)).not.toHaveClass(/moving/);
  expect(await saved(page)).toEqual(nested);
  // On the status bar under the terminals.
  await grab(page, "b");
  const status = (await page.locator("#status").boundingBox())!;
  await page.mouse.move(status.x + status.width / 2, status.y + status.height / 2, { steps: 3 });
  await page.mouse.up();
  expect(await saved(page)).toEqual(nested);
  // On the divider between the two sides.
  await grab(page, "b");
  const g = (await view(page).locator(".gutter").first().boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2, { steps: 3 });
  await expect(page.locator(".drop")).toHaveCount(0);
  await page.mouse.up();
  expect(await saved(page)).toEqual(nested);
  expect(await boxes(page)).toEqual(before);
  await expectFilled(page);
  // And the divider was not dragged by it.
  await expect(view(page).locator(".gutter.dragging")).toHaveCount(0);
});

// --- the terminals themselves -----------------------------------------------------

test("moved terminals are the same terminals: not made again, not attached again", async ({ page }) => {
  const daemon = await openWith(page, nested);
  await expect.poll(async () => (await daemon.calls("attach")).map((c) => c.session).sort()).toEqual(["a", "b", "c"]);
  await expect(page.locator("#state")).toHaveText("attached");
  for (const id of ["a", "b", "c"]) await daemon.output(id, `this is terminal ${id}\r\n`);
  for (const id of ["a", "b", "c"]) await expect(cell(page, id).locator(".xterm-rows")).toContainText(`this is terminal ${id}`);
  await tagPanes(page);

  await drag(page, "c", "a", "left");
  await expectFilled(page);
  await drag(page, "a", "b", "center");
  await expectFilled(page);
  await drag(page, "b", "c", "bottom");
  await expectFilled(page);
  await page.keyboard.press("Meta+Alt+ArrowUp");
  await expect.poll(() => saved(page)).toEqual(row([col(["b", "c"]), "a"], [2 / 3, 4 / 3]));
  await expectFilled(page);

  expect(await paneTags(page)).toEqual({ a: "a", b: "b", c: "c" });
  for (const id of ["a", "b", "c"]) await expect(cell(page, id).locator(".xterm-rows")).toContainText(`this is terminal ${id}`);
  expect((await daemon.calls("attach")).map((c) => c.session).sort()).toEqual(["a", "b", "c"]);
  expect(await daemon.calls("detach")).toEqual([]);
  expect(await daemon.calls("create_session")).toEqual([]);
  expect(await daemon.calls("close_session")).toEqual([]);

  // The keyboard is in the one moved last, and what is typed goes to it.
  await expect(cell(page, "b")).toHaveClass(/focused/);
  await page.keyboard.type("x");
  await expect.poll(() => daemon.calls("pty_write")).toEqual([{ session: "b", data: "x" }]);
  // And output still arrives in each.
  await daemon.output("c", "more for c\r\n");
  await expect(cell(page, "c").locator(".xterm-rows")).toContainText("more for c");
});

test("a moved terminal is told its new size", async ({ page }) => {
  const daemon = await openWith(page, row(["a", "b"], [1.5, 0.5]));
  await expect(page.locator("#state")).toHaveText("attached");
  const size = async (id: string) =>
    [...(await daemon.calls("attach")), ...(await daemon.calls("pty_resize"))].filter((c) => c.session === id).at(-1)!.cols as number;
  await expect.poll(async () => (await size("a")) > (await size("b"))).toBe(true);
  const wide = await size("a");
  const narrow = await size("b");
  await drag(page, "a", "b", "center");
  await expectFilled(page);
  await expect.poll(() => size("a")).toBe(narrow);
  await expect.poll(() => size("b")).toBe(wide);
});

test("a moved arrangement survives a reload, and closing and splitting after it", async ({ page }) => {
  await openWith(page, nested);
  await drag(page, "a", "c", "right");
  await expect.poll(() => saved(page)).toEqual(col(["b", row(["c", "a"])]));
  await expectFilled(page);
  const before = await boxes(page);

  await page.reload();
  await expect(cells(page)).toHaveCount(3);
  await expectFilled(page);
  expect(await boxes(page)).toEqual(before);

  const t1 = await splitPane(page, "a", "down");
  await expectFilled(page);
  await drag(page, t1, "b", "left");
  await expectFilled(page);
  await expectBeside(page, t1, "b", "left");
  await closePane(page, "c");
  await expectFilled(page);
  await closePane(page, "b");
  await expectFilled(page);
  expectTidy(((await savedLayouts(page)) as Record<string, Tree>).a);
});

test("each session's terminals move within that session only", async ({ page }) => {
  await openMain(page, {
    sessions: [shell("a"), shell("b", { pane_of: "a" }), shell("x"), shell("y", { pane_of: "x" })],
    storage: { "paddock.layouts": JSON.stringify({ a: two, x: col(["x", "y"]) }) },
  });
  await expect(cells(page)).toHaveCount(2);
  await drag(page, "a", "b", "right");
  await expect.poll(() => savedLayouts(page)).toEqual({ a: row(["b", "a"]), x: col(["x", "y"]) });
  await page.locator("#sessions .session").nth(1).locator(".head").click();
  await expect.poll(() => shownIds(page)).toEqual(["x", "y"]);
  await drag(page, "y", "x", "top");
  await expect.poll(() => savedLayouts(page)).toEqual({ a: row(["b", "a"]), x: col(["y", "x"]) });
  await expectFilled(page);
});

// --- from the keyboard ------------------------------------------------------------

/** Gives terminal `id` the keyboard, as a click in it does. */
async function focus(page: Page, id: string) {
  const b = (await cell(page, id).boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await expect(cell(page, id)).toHaveClass(/focused/);
}

for (const os of [
  { name: "macOS", platform: "MacIntel", keys: "Meta+Alt" },
  { name: "Linux", platform: "Linux x86_64", keys: "Control+Alt+Shift" },
]) {
  test(`on ${os.name}, ${os.keys} with an arrow swaps the focused terminal with its neighbour`, async ({ page }) => {
    const daemon = await openWith(page, nested, os.platform);
    await expect(page.locator("#state")).toHaveText("attached");
    const press = (arrow: string) => page.keyboard.press(`${os.keys}+Arrow${arrow}`);
    await focus(page, "b");

    // Nothing above it or to its right.
    await press("Up");
    await press("Right");
    expect(await saved(page)).toEqual(nested);

    await press("Down");
    await expect.poll(() => saved(page)).toEqual(row(["a", col(["c", "b"])]));
    await expectFilled(page);
    await expect(cell(page, "b")).toHaveClass(/focused/);
    // At the bottom now.
    await press("Down");
    expect(await saved(page)).toEqual(row(["a", col(["c", "b"])]));

    await press("Up");
    await expect.poll(() => saved(page)).toEqual(nested);
    await expectFilled(page);

    await press("Left");
    await expect.poll(() => saved(page)).toEqual(row(["b", col(["a", "c"])]));
    await expectFilled(page);
    await press("Left");
    expect(await saved(page)).toEqual(row(["b", col(["a", "c"])]));

    // Two are beside it now, each along half of its edge: the first of them.
    await press("Right");
    await expect.poll(() => saved(page)).toEqual(nested);
    await expectFilled(page);

    // The keyboard stayed with the terminal through all of it, and none of
    // the key presses reached it.
    await expect(cell(page, "b")).toHaveClass(/focused/);
    await expect(view(page).locator(".cell.focused")).toHaveCount(1);
    expect(await daemon.calls("pty_write")).toEqual([]);
    await page.keyboard.type("x");
    await expect.poll(() => daemon.calls("pty_write")).toEqual([{ session: "b", data: "x" }]);
  });
}

test("the neighbour is the terminal across the edge, not the next one in the arrangement", async ({ page }) => {
  // a over b on the left, c over d on the right: d's left neighbour is b.
  await openWith(page, row([col(["a", "b"]), col(["c", "d"])]));
  await focus(page, "d");
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(() => saved(page)).toEqual(row([col(["a", "d"]), col(["c", "b"])]));
  await expectFilled(page);
  await page.keyboard.press("Meta+Alt+ArrowUp");
  await expect.poll(() => saved(page)).toEqual(row([col(["d", "a"]), col(["c", "b"])]));
  await page.keyboard.press("Meta+Alt+ArrowRight");
  await expect.poll(() => saved(page)).toEqual(row([col(["c", "a"]), col(["d", "b"])]));
  await expectFilled(page);
  await expect(cell(page, "d")).toHaveClass(/focused/);
});

test("the move keys do nothing in a session with one terminal, and other arrows are the terminal's", async ({ page }) => {
  const daemon = await openMain(page, { sessions: [shell("a")] });
  await expect(page.locator("#state")).toHaveText("attached");
  for (const arrow of ["Left", "Right", "Up", "Down"]) await page.keyboard.press(`Meta+Alt+Arrow${arrow}`);
  expect(await savedLayouts(page)).toEqual({});
  await expectFilled(page);
  expect(await daemon.calls("pty_write")).toEqual([]);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => (await daemon.calls("pty_write")).length).toBe(1);
});

// --- zoom, and a terminal alone ---------------------------------------------------

test("a zoomed terminal cannot be moved: no grip, and the keys do nothing", async ({ page }) => {
  await openWith(page, nested);
  await focus(page, "b");
  await page.keyboard.press("Meta+Shift+Enter");
  await expect(view(page)).toHaveClass(/zoomed/);
  await expect(cell(page, "b")).toHaveClass(/zoom/);
  // Its buttons are showing, without the grip.
  await expect(cell(page, "b").locator(".tools button.z")).toBeVisible();
  await expect(cell(page, "b").locator(".tools button.grip")).toBeHidden();
  for (const arrow of ["Left", "Right", "Up", "Down"]) await page.keyboard.press(`Meta+Alt+Arrow${arrow}`);
  expect(await saved(page)).toEqual(nested);
  await expect(view(page)).toHaveClass(/zoomed/);
  await expect(cell(page, "b")).toHaveClass(/zoom/);

  // Back from zoom, both ways of moving are there again.
  await page.keyboard.press("Meta+Shift+Enter");
  await expect(view(page)).not.toHaveClass(/zoomed/);
  await expectFilled(page);
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(() => saved(page)).toEqual(row(["b", col(["a", "c"])]));
  await drag(page, "b", "c", "bottom");
  await expect.poll(() => saved(page)).toEqual(col(["a", "c", "b"], [1.5, 0.75, 0.75]));
  await expectFilled(page);
});

test("the grip is there only when the session shows more than one terminal", async ({ page }) => {
  await openMain(page, { sessions: [shell("a")] });
  await cell(page, "a").hover();
  await expect(cell(page, "a").locator('.tools button[title^="Split right"]')).toBeVisible();
  await expect(cell(page, "a").locator(".tools button.grip")).toBeHidden();

  const t1 = await splitPane(page, "a", "right");
  for (const id of ["a", t1]) {
    await cell(page, id).hover();
    const grip = cell(page, id).locator(".tools button.grip");
    await expect(grip).toBeVisible();
    await expect(grip).toHaveAttribute("title", "Drag to move this terminal");
    // The first of the buttons.
    expect(await cell(page, id).locator(".tools button").first().getAttribute("class")).toBe("grip");
  }
  await closePane(page, t1);
  await cell(page, "a").hover();
  await expect(cell(page, "a").locator(".tools button.grip")).toBeHidden();
});
