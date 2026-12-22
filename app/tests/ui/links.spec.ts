//! Links in a terminal: ⌘-click (Ctrl-click on Linux) opens them, a plain
//! click is left to selecting text.
//!
//! The terminal draws its text itself, so there is no element to click: the
//! tests work out where a character is from the size of the terminal and its
//! number of columns and rows, and move the real pointer there.
import type { Page } from "@playwright/test";
import { cell, expect, openMain, shell, splitPane, test, type Daemon, type Seed } from "./harness";

const URL = "https://example.com/docs/page?q=1";
/** The address on the first line, more text, and a link the program marked
 *  itself (OSC 8) on the third. */
const SCREEN = `${URL} and more\r\nno link here\r\n\x1b]8;;https://example.org/marked\x07build.log\x1b]8;;\x07\r\n`;

async function openTerminal(page: Page, seed: Seed = {}): Promise<Daemon> {
  const daemon = await openMain(page, { sessions: [shell("a")], scrollback: { a: SCREEN }, ...seed });
  await expect(page.locator("#state")).toHaveText("attached");
  return daemon;
}

/** The middle of the character at `column`, `row` (from 0) of terminal `id`. */
async function at(page: Page, daemon: Daemon, column: number, row: number, id = "a") {
  const size = [...(await daemon.calls("attach")), ...(await daemon.calls("pty_resize"))].filter((c) => c.session === id).at(-1)!;
  const box = (await cell(page, id).locator(".xterm-screen").boundingBox())!;
  const width = box.width / (size.cols as number);
  const height = box.height / (size.rows as number);
  return { x: box.x + (column + 0.5) * width, y: box.y + (row + 0.5) * height };
}

/** Moves the pointer onto a character and waits for the terminal to say what is there. */
async function hover(page: Page, daemon: Daemon, column: number, row: number, hint: string | RegExp, id = "a") {
  const { x, y } = await at(page, daemon, column, row, id);
  // The terminal looks for links when the pointer moves, and it may still be
  // drawing the text: move again until the status bar answers.
  await expect(async () => {
    await page.mouse.move(x + 1, y);
    await page.mouse.move(x, y);
    await expect(page.locator("#detail")).toHaveText(hint, { timeout: 250 });
  }).toPass();
  return { x, y };
}

async function click(page: Page, point: { x: number; y: number }, modifier?: "Meta" | "Control" | "Shift" | "Alt") {
  if (modifier) await page.keyboard.down(modifier);
  await page.mouse.click(point.x, point.y);
  if (modifier) await page.keyboard.up(modifier);
}

for (const os of [
  { name: "macOS", platform: "MacIntel", key: "Meta", other: "Control", hint: "⌘-click" },
  { name: "Linux", platform: "Linux x86_64", key: "Control", other: "Meta", hint: "Ctrl-click" },
] as const) {
  test.describe(`on ${os.name}`, () => {
    test(`${os.hint} on a web address opens it`, async ({ page }) => {
      const daemon = await openTerminal(page, { platform: os.platform });
      const point = await hover(page, daemon, 10, 0, `${os.hint} to open ${URL}`);
      await click(page, point, os.key);
      await expect.poll(() => daemon.calls("open_url")).toEqual([{ url: URL }]);
    });

    test("a plain click on a web address opens nothing", async ({ page }) => {
      const daemon = await openTerminal(page, { platform: os.platform });
      const point = await hover(page, daemon, 10, 0, `${os.hint} to open ${URL}`);
      await click(page, point);
      await click(page, point, "Shift");
      await click(page, point, "Alt");
      // The other system's key is not this one's.
      await click(page, point, os.other);
      // Something that does arrive, to know the clicks above have been handled.
      await click(page, point, os.key);
      await expect.poll(() => daemon.calls("open_url")).toEqual([{ url: URL }]);
    });

    test(`${os.hint} on a link the program marked opens where it leads`, async ({ page }) => {
      const daemon = await openTerminal(page, { platform: os.platform });
      const point = await hover(page, daemon, 3, 2, `${os.hint} to open https://example.org/marked`);
      await click(page, point);
      await click(page, point, os.key);
      await expect.poll(() => daemon.calls("open_url")).toEqual([{ url: "https://example.org/marked" }]);
    });
  });
}

test("the status bar names the link under the pointer, and goes back when it leaves", async ({ page }) => {
  const daemon = await openTerminal(page);
  await expect(page.locator("#detail")).toHaveText("a · pid 100");
  await hover(page, daemon, 0, 0, `⌘-click to open ${URL}`);
  // The last character of the address still, the space after it no longer.
  await hover(page, daemon, URL.length - 1, 0, `⌘-click to open ${URL}`);
  await hover(page, daemon, URL.length + 2, 0, "a · pid 100");
  await hover(page, daemon, 3, 2, "⌘-click to open https://example.org/marked");
  await hover(page, daemon, 3, 1, "a · pid 100");
});

test("⌘-click away from a link opens nothing", async ({ page }) => {
  const daemon = await openTerminal(page);
  await click(page, await hover(page, daemon, 3, 1, "a · pid 100"), "Meta");
  await click(page, await hover(page, daemon, URL.length + 6, 0, "a · pid 100"), "Meta");
  await click(page, await hover(page, daemon, 3, 0, /⌘-click/), "Meta");
  await expect.poll(() => daemon.calls("open_url")).toEqual([{ url: URL }]);
});

test("an address printed later is a link too, in whichever terminal it is", async ({ page }) => {
  const daemon = await openTerminal(page, { scrollback: {} });
  const b = await splitPane(page, "a", "right");
  await expect(page.locator("#state")).toHaveText("attached");
  await daemon.output(b, "\r\nsee http://localhost:5173/ for the preview\r\n");
  // After the "$ " the terminal starts with: the second line, from column 4.
  const point = await hover(page, daemon, 8, 1, "⌘-click to open http://localhost:5173/", b);
  await click(page, point, "Meta");
  await expect.poll(() => daemon.calls("open_url")).toEqual([{ url: "http://localhost:5173/" }]);
});

// BUG in the app, see `openLink` and `renderStatus` in src/main.ts: when
// `open_url` fails, `openLink` keeps the reason in `lastError` and redraws the
// status bar, but the status bar shows `lastError` only while the terminal is
// not attached, and a link can only be clicked in one that is. The reason is
// never seen: ⌘-click on a link that cannot be opened does nothing at all.
test.fail("a link that cannot be opened says why in the status bar", async ({ page }) => {
  const daemon = await openTerminal(page);
  await daemon.fail("open_url", "not opening the link: no browser");
  const point = await hover(page, daemon, 10, 0, /⌘-click/);
  await click(page, point, "Meta");
  await expect.poll(() => daemon.calls("open_url")).toHaveLength(1);
  // Off the link, so that the hint about it is not what the status bar shows.
  await page.mouse.move(point.x, point.y + 200);
  await expect(page.locator("#detail")).toContainText("not opening the link: no browser", { timeout: 1000 });
});
