import type { Page } from "@playwright/test";
import { ALPHA, HOME, claude, expect, openMain, shell, test } from "./harness";

const TREE = `${ALPHA}-fix-login`;
const row = (page: Page, title: string) =>
  page.locator("#sessions li.session").filter({ has: page.locator(":scope > .head .title", { hasText: new RegExp(`^${title}$`) }) });
const dialog = (page: Page) => page.locator("dialog#changes");
const open = async (page: Page, title: string) => {
  await row(page, title).locator(":scope > .head").hover();
  await row(page, title).locator(":scope > .head button.changes").click();
  await expect(dialog(page)).toBeVisible();
};

const sessions = [
  claude("a1", { cwd: ALPHA, project: ALPHA, name: "coordinator", branch: "main" }),
  claude("w1", { parent: "a1", cwd: TREE, project: ALPHA, name: "fix login", branch: "fix-login" }),
  shell("w1b", { pane_of: "w1", cwd: TREE, project: ALPHA, branch: "fix-login" }),
  shell("o1", { cwd: `${HOME}/scratch`, name: "scratch" }),
];

const work = (more: Record<string, unknown> = {}) => ({
  root: TREE,
  branch: "fix-login",
  target: { root: ALPHA, name: "main", ahead: 0 },
  commits: [
    { id: "b2c3d4e", subject: "Check the token before the session" },
    { id: "a1b2c3d", subject: "Add a failing test" },
  ],
  more_commits: 0,
  files: [
    { path: "src/auth/login.ts", status: "modified", added: 12, removed: 3 },
    { path: "src/auth/old.ts", status: "deleted", added: 0, removed: 40 },
    { path: "tests/login.test.ts", status: "added", added: 25, removed: 0 },
    { path: "logo.png", status: "modified", added: null, removed: null },
  ],
  uncommitted: 0,
  ...more,
});

const diffs = {
  "src/auth/login.ts": [
    "diff --git a/src/auth/login.ts b/src/auth/login.ts",
    "index 1111111..2222222 100644",
    "--- a/src/auth/login.ts",
    "+++ b/src/auth/login.ts",
    "@@ -10,3 +10,4 @@ export function login() {",
    "   const session = read();",
    "-  return session;",
    "+  if (!token) return null;",
    "+  return session;",
    " }",
    "",
  ].join("\n"),
  "tests/login.test.ts": ["@@ -0,0 +1,2 @@", "+test(\"logs in\", () => {", "+});"].join("\n"),
  "logo.png": "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
};

test("a worker's changes are listed, and each file's diff is shown", async ({ page }) => {
  const daemon = await openMain(page, { sessions, changes: { [TREE]: work() }, diffs });
  await open(page, "fix login");
  // Looking at the changes does not switch to the session.
  expect(await daemon.calls("changes_read")).toEqual([{ dir: TREE }]);
  await expect(dialog(page).locator("h2")).toHaveText("Changes · fix login");
  await expect(dialog(page).locator(".summary")).toHaveText("fix-login → main · 4 files · 2 commits");
  await expect(dialog(page).locator(".commits li")).toHaveText(["b2c3d4eCheck the token before the session", "a1b2c3dAdd a failing test"]);
  const files = dialog(page).locator(".files li");
  await expect(files.locator(".path")).toHaveText(["src/auth/login.ts", "src/auth/old.ts", "tests/login.test.ts", "logo.png"]);
  await expect(files.nth(0).locator(".added")).toHaveText("+12");
  await expect(files.nth(0).locator(".removed")).toHaveText("−3");
  await expect(files.nth(3).locator(".added")).toHaveText("bin");

  // The first file is open, without git's own header.
  await expect(files.nth(0)).toHaveClass(/selected/);
  const lines = dialog(page).locator(".diff .line");
  await expect(lines).toHaveCount(6);
  await expect(lines.nth(0)).toHaveAttribute("data-kind", "hunk");
  await expect(lines.nth(2)).toHaveAttribute("data-kind", "del");
  await expect(lines.nth(2)).toHaveText("-  return session;");
  await expect(lines.nth(3)).toHaveAttribute("data-kind", "add");

  await files.nth(2).click();
  await expect(files.nth(2)).toHaveClass(/selected/);
  await expect(lines).toHaveText(["@@ -0,0 +1,2 @@", '+test("logs in", () => {', "+});"]);
  await files.nth(3).click();
  await expect(lines).toHaveText(["A binary file."]);

  await dialog(page).getByRole("button", { name: "Close" }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await daemon.calls("pty_write")).toEqual([]);
});

test("committed work is merged, and the worker can then be removed with its worktree", async ({ page }) => {
  const daemon = await openMain(page, { sessions, changes: { [TREE]: work() }, diffs });
  await open(page, "fix login");
  const merge = dialog(page).locator("button.primary");
  await expect(merge).toHaveText("Merge into main");
  await expect(merge).toBeEnabled();
  await merge.click();
  expect(await daemon.calls("changes_merge")).toEqual([{ dir: TREE }]);
  await expect(dialog(page).locator(".notice")).toHaveText("Merged into main. Fast-forward");
  await expect(dialog(page).locator(".notice")).toHaveAttribute("data-kind", "ok");
  await expect(dialog(page).locator(".diff")).toHaveText("Nothing has changed.");
  await expect(merge).toBeHidden();

  // Nothing is lost now, so one click removes it: the session and its extra terminal first.
  const remove = dialog(page).locator("button.discard");
  await expect(remove).toHaveText("Remove worker and worktree");
  await remove.click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await daemon.calls("close_session")).toEqual([{ session: "w1b" }, { session: "w1" }]);
  expect(await daemon.calls("worktree_remove")).toEqual([{ dir: TREE, force: false }]);
  await expect(row(page, "fix login")).toHaveCount(0);
});

test("work that is not committed cannot be merged, and says so", async ({ page }) => {
  await openMain(page, {
    sessions,
    changes: { [TREE]: work({ uncommitted: 2, target: { root: ALPHA, name: "main", ahead: 3 } }) },
    diffs,
  });
  await open(page, "fix login");
  await expect(dialog(page).locator(".summary")).toHaveText(
    "fix-login → main · 4 files · 2 commits · 2 not committed · main has 3 commits it does not",
  );
  const merge = dialog(page).locator("button.primary");
  await expect(merge).toBeDisabled();
  await expect(merge).toHaveAttribute("title", "Only commits are merged: have the work committed first");
});

test("a merge that fails says why and changes nothing here", async ({ page }) => {
  const daemon = await openMain(page, { sessions, changes: { [TREE]: work() }, diffs });
  await open(page, "fix login");
  await daemon.fail("changes_merge", "fix-login conflicts with main. Nothing was merged.");
  await dialog(page).locator("button.primary").click();
  await expect(dialog(page).locator(".notice")).toHaveText("fix-login conflicts with main. Nothing was merged.");
  await expect(dialog(page).locator(".notice")).toHaveAttribute("data-kind", "error");
  await expect(dialog(page).locator(".files li")).toHaveCount(4);
  await expect(dialog(page).locator("button.primary")).toBeEnabled();
  await expect(dialog(page).locator("button.discard")).toHaveText("Discard…");
});

test("discarding unmerged work takes a second click that says what goes", async ({ page }) => {
  const daemon = await openMain(page, { sessions, changes: { [TREE]: work({ uncommitted: 1 }) }, diffs });
  await open(page, "fix login");
  const discard = dialog(page).locator("button.discard");
  await discard.click();
  await expect(discard).toHaveText("Delete 2 commits and 1 uncommitted?");
  expect(await daemon.calls("worktree_remove")).toEqual([]);
  // Moving away takes the question back.
  await dialog(page).locator("h2").hover();
  await expect(discard).toHaveText("Discard…");

  await discard.click();
  await discard.click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await daemon.calls("close_session")).toEqual([{ session: "w1b" }, { session: "w1" }]);
  expect(await daemon.calls("worktree_remove")).toEqual([{ dir: TREE, force: true }]);
});

test("a session in the main checkout shows its uncommitted changes and has nothing to merge", async ({ page }) => {
  await openMain(page, {
    sessions,
    changes: {
      [ALPHA]: {
        root: ALPHA,
        branch: "main",
        target: null,
        commits: [],
        more_commits: 0,
        files: [{ path: "notes.md", status: "untracked", added: 2, removed: 0 }],
        uncommitted: 1,
      },
    },
    diffs: { "notes.md": "@@ -0,0 +1,2 @@\n+one\n+two" },
  });
  await open(page, "coordinator");
  await expect(dialog(page).locator(".summary")).toHaveText("main, since its last commit · 1 file · 1 not committed");
  await expect(dialog(page).locator("button.primary")).toBeHidden();
  await expect(dialog(page).locator("button.discard")).toBeHidden();
  await expect(dialog(page).locator(".diff .line")).toHaveText(["@@ -0,0 +1,2 @@", "+one", "+two"]);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
});

test("only sessions in a repository offer their changes", async ({ page }) => {
  await openMain(page, { sessions });
  await expect(row(page, "fix login").locator(":scope > .head button.changes")).toBeAttached();
  await expect(row(page, "fix login").locator(":scope > .head button.changes")).not.toHaveAttribute("hidden");
  await expect(row(page, "scratch").locator(":scope > .head button.changes")).toHaveAttribute("hidden");
});
