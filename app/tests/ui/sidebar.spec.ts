//! The sidebar: sessions under their projects, workers under their
//! coordinators, a session's extra terminals, and what the rows say and do.
import type { Page } from "@playwright/test";
import {
  ALPHA,
  BETA,
  HOME,
  cell,
  cells,
  claude,
  expect,
  openMain,
  shell,
  shortcut,
  shownIds,
  test,
  type SessionInfo,
  expectFilled,
} from "./harness";

const GAMMA = `${HOME}/projects/gamma`;

/** The sidebar as text: one line per project header, session and listed
 *  terminal, sessions indented by how deep they are nested. */
function outline(page: Page): Promise<string[]> {
  return page.locator("#sessions > li").evaluateAll((nodes) =>
    nodes.flatMap((node) => {
      const li = node as HTMLElement;
      if (li.classList.contains("project")) {
        return [`[${li.querySelector(".name")!.textContent}] ${li.querySelector(".count")!.textContent}`];
      }
      const indent = "  ".repeat(parseInt(li.style.marginLeft || "0", 10) / 14);
      const lines = [indent + li.querySelector(".head .title")!.textContent];
      for (const term of li.querySelectorAll(".agent.term .title")) lines.push(`${indent}  terminal: ${term.textContent}`);
      return lines;
    }),
  );
}

/** A session's row, by its title. */
const row = (page: Page, title: string) =>
  page.locator("#sessions > li.session").filter({ has: page.locator(".head .title", { hasText: new RegExp(`^${title}$`) }) });
/** A project's header, by its name. */
const project = (page: Page, name: string) =>
  page.locator("#sessions > li.project").filter({ has: page.locator(".name", { hasText: new RegExp(`^${name}$`) }) });

/** Listed out of order on purpose: the sidebar does the grouping. */
const fleet: SessionInfo[] = [
  shell("o1", { cwd: `${HOME}/scratch`, name: "scratch" }),
  claude("a1", { cwd: ALPHA, project: ALPHA, name: "coordinator", branch: "main" }),
  claude("b1", { cwd: BETA, project: BETA, name: "beta work" }),
  claude("w1", { parent: "a1", cwd: `${ALPHA}-worktrees/w1`, project: ALPHA, name: "worker one" }),
  // A worker sent to another repository stays with its coordinator.
  claude("w2", { parent: "a1", cwd: GAMMA, project: GAMMA, name: "worker two" }),
  claude("w3", { parent: "w1", cwd: `${ALPHA}-worktrees/w3`, project: ALPHA, name: "helper" }),
  // Two extra terminals of the coordinator: one runs Claude Code, one is a shell.
  claude("t1", { pane_of: "a1", cwd: ALPHA, project: ALPHA, name: "side claude" }),
  shell("t2", { pane_of: "a1", cwd: ALPHA, project: ALPHA, name: "side shell" }),
  shell("a2", { cwd: `${ALPHA}/docs`, project: ALPHA, name: "docs" }),
  shell("o2", { cwd: "/tmp", name: "tmp" }),
];

test.describe("grouping", () => {
  test("sessions are listed under their repository, workers under their coordinator, Other last", async ({ page }) => {
    await openMain(page, { sessions: fleet });
    expect(await outline(page)).toEqual([
      "[alpha] 5",
      "coordinator",
      "  terminal: side claude",
      "  worker one",
      "    helper",
      "  worker two",
      "docs",
      "[beta] 1",
      "beta work",
      "[Other] 2",
      "scratch",
      "tmp",
    ]);
    await expect(project(page, "alpha")).toHaveAttribute("title", "~/projects/alpha");
    await expect(project(page, "Other")).toHaveAttribute("title", "Sessions outside any git repository");
  });

  test("the count on a header is the number of sessions under it, extra terminals not counted", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet });
    await expect(project(page, "alpha").locator(".count")).toHaveText("5");
    await expect(project(page, "beta").locator(".count")).toHaveText("1");
    await expect(project(page, "Other").locator(".count")).toHaveText("2");

    await daemon.setSessions([...fleet, shell("b2", { cwd: BETA, project: BETA }), shell("t3", { pane_of: "b1", cwd: BETA, project: BETA })]);
    await expect(project(page, "beta").locator(".count")).toHaveText("2");
    await daemon.setSessions(fleet.filter((s) => !["w2", "o2", "t1"].includes(s.id)));
    await expect(project(page, "alpha").locator(".count")).toHaveText("4");
    await expect(project(page, "Other").locator(".count")).toHaveText("1");
  });

  test("a project whose last session closes loses its header", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet });
    await daemon.setSessions(fleet.filter((s) => s.id !== "b1"));
    await expect(project(page, "beta")).toHaveCount(0);
    expect((await outline(page)).filter((line) => line.startsWith("["))).toEqual(["[alpha] 5", "[Other] 2"]);
  });

  test("there are no headers while no session is in a repository", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("o1", { name: "one" }), shell("o2", { name: "two" })] });
    expect(await outline(page)).toEqual(["one", "two"]);
    // The first session in a repository brings them in, "Other" included.
    await daemon.add(shell("a1", { cwd: ALPHA, project: ALPHA, name: "three" }));
    await expect.poll(() => outline(page)).toEqual(["[alpha] 1", "three", "[Other] 2", "one", "two"]);
  });

  test("two projects with the same folder name show more of the path", async ({ page }) => {
    const other = `${HOME}/work/alpha`;
    await openMain(page, {
      sessions: [
        shell("a", { cwd: ALPHA, project: ALPHA, name: "one" }),
        shell("b", { cwd: other, project: other, name: "two" }),
        shell("c", { cwd: BETA, project: BETA, name: "three" }),
      ],
    });
    await expect.poll(() => outline(page)).toEqual(["[~/projects/alpha] 1", "one", "[~/work/alpha] 1", "two", "[beta] 1", "three"]);
  });

  test("a worker whose coordinator is gone is listed on its own", async ({ page }) => {
    await openMain(page, { sessions: [claude("w", { parent: "gone", cwd: ALPHA, project: ALPHA, name: "orphan" })] });
    expect(await outline(page)).toEqual(["[alpha] 1", "orphan"]);
  });

  test("clicking a header folds its project, and the fold is remembered", async ({ page }) => {
    // The session on screen is in alpha; showing a session unfolds its project.
    await openMain(page, { sessions: fleet });
    const folded = ["[alpha] 5", "coordinator", "  terminal: side claude", "  worker one", "    helper", "  worker two", "docs", "[beta] 1", "[Other] 2", "scratch", "tmp"];
    await project(page, "beta").click();
    await expect(project(page, "beta")).toHaveClass(/collapsed/);
    expect(await outline(page)).toEqual(folded);

    await page.reload();
    await expect(page.locator("#state")).not.toHaveText("connecting");
    await expect(project(page, "beta")).toHaveClass(/collapsed/);
    expect(await outline(page)).toEqual(folded);

    await project(page, "beta").click();
    await expect(project(page, "beta")).not.toHaveClass(/collapsed/);
    await expect(row(page, "beta work")).toBeVisible();
  });

  test("the project of the session on screen can be folded too", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet });
    await project(page, "alpha").click();
    await expect(project(page, "alpha")).toHaveClass(/collapsed/);
    expect(await outline(page)).toEqual(["[alpha] 5", "[beta] 1", "beta work", "[Other] 2", "scratch", "tmp"]);
    // It stays folded while the list refreshes.
    await daemon.update("b1", { name: "beta again" });
    await expect(row(page, "beta again")).toHaveCount(1);
    await expect(project(page, "alpha")).toHaveClass(/collapsed/);
  });

  test("a folded project says when a session inside wants you, and unfolds when one is shown", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet, storage: { "paddock.active": "b1" } });
    await project(page, "alpha").click();
    await expect(project(page, "alpha")).toHaveAttribute("data-attention", "");
    await daemon.update("w1", { asking: "Do you trust this folder?" });
    await expect(project(page, "alpha")).toHaveAttribute("data-attention", "asking");

    // Going to the waiting session unfolds its project.
    await page.locator("#waiting").click();
    await expect(project(page, "alpha")).not.toHaveClass(/collapsed/);
    await expect(row(page, "worker one")).toHaveClass(/active/);
  });
});

test.describe("extra terminals", () => {
  test("one that runs Claude Code gets a row under its session, a plain shell does not", async ({ page }) => {
    await openMain(page, { sessions: fleet });
    const terms = row(page, "coordinator").locator(".agent.term");
    await expect(terms).toHaveCount(1);
    await expect(terms.locator(".title")).toHaveText("side claude");
    await expect(terms.locator(".sub")).toHaveText("~/projects/alpha · working");
    await expect(page.locator("#sessions")).not.toContainText("side shell");
    // Neither is a session of its own; the session says how many terminals it has.
    await expect(page.locator("#sessions > li.session")).toHaveCount(8);
    await expect(row(page, "coordinator").locator(".head .sub")).toContainText("3 terminals");
  });

  test("the row comes when Claude Code starts in a split and goes when it leaves", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet });
    const terms = row(page, "coordinator").locator(".agent.term");
    const started = claude("t2", { pane_of: "a1", cwd: ALPHA, project: ALPHA, name: "second claude" });
    await daemon.update("t2", started);
    await expect(terms.locator(".title")).toHaveText(["side claude", "second claude"]);

    await daemon.update("t1", { claude: null, command: null });
    await expect(terms.locator(".title")).toHaveText(["second claude"]);
    await daemon.setSessions(fleet.filter((s) => s.id !== "t1" && s.id !== "t2"));
    await expect(terms).toHaveCount(0);
    await expect(row(page, "coordinator").locator(".head .sub")).not.toContainText("terminals");
  });

  test("its row shows what its Claude is doing and when it asks", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet, storage: { "paddock.active": "b1" } });
    const term = row(page, "coordinator").locator(".agent.term");
    await expect(term.locator(".dot")).toHaveAttribute("data-state", "busy");
    await daemon.update("t1", { claude: { ...fleet[6].claude!, waiting: "Allow Bash: make test?" } });
    await expect(term.locator(".sub")).toHaveText("~/projects/alpha · Allow Bash: make test?");
    await expect(term.locator(".dot")).toHaveAttribute("data-state", "approval");
    await expect(term).toHaveAttribute("data-attention", "asking");
    // The session it belongs to is marked too.
    await expect(row(page, "coordinator")).toHaveAttribute("data-attention", "asking");
  });

  test("clicking the row shows the session with the keyboard in that terminal", async ({ page }) => {
    await openMain(page, { sessions: fleet, storage: { "paddock.active": "b1" } });
    await expect(row(page, "beta work")).toHaveClass(/active/);
    const term = row(page, "coordinator").locator(".agent.term");
    await expect(term).not.toHaveClass(/selected/);

    await term.click();
    await expect(row(page, "coordinator")).toHaveClass(/active/);
    expect(await shownIds(page)).toEqual(["a1", "t1", "t2"]);
    await expect(cell(page, "t1")).toHaveClass(/focused/);
    await expect(term).toHaveClass(/selected/);

    // Moving to another terminal of the session takes the mark off the row.
    await cell(page, "t2").click({ position: { x: 30, y: 60 } });
    await expect(cell(page, "t2")).toHaveClass(/focused/);
    await expect(term).not.toHaveClass(/selected/);
  });
});

test.describe("renaming a project", () => {
  // Saved settings, so that the only saves are the ones a rename makes.
  const seed = { sessions: fleet, settings: {} };
  const field = (page: Page) => page.locator("#sessions li.project .name input");

  test("double-click, type, Enter: the new name is shown and saved", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await project(page, "alpha").locator(".name").dblclick();
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue("alpha");
    // The old name is selected: typing replaces it.
    await page.keyboard.type("Main app");
    await page.keyboard.press("Enter");

    await expect(field(page)).toHaveCount(0);
    await expect(project(page, "Main app")).toHaveCount(1);
    await expect(project(page, "alpha")).toHaveCount(0);
    expect((await daemon.savedSettings())?.projectNames).toEqual({ [ALPHA]: "Main app" });
    // Renaming did not fold the project.
    await expect(project(page, "Main app")).not.toHaveClass(/collapsed/);
    // The keyboard is back in the terminal.
    await expect(page.locator(".cell.focused .xterm-helper-textarea")).toBeFocused();

    // It is there the next time the window opens.
    await page.reload();
    await expect(project(page, "Main app")).toHaveCount(1);
  });

  // Once a bug, see `renameProject` in src/main.ts.
  test("the Enter that keeps a new name is not typed into the terminal", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await expect(page.locator("#state")).toHaveText("attached");
    await project(page, "alpha").locator(".name").dblclick();
    await page.keyboard.type("Main app");
    await page.keyboard.press("Enter");
    await expect(project(page, "Main app")).toHaveCount(1);
    // Long enough for a key to reach the terminal, as it does in the tests of splits.
    await page.waitForTimeout(250);
    expect(await daemon.calls("pty_write")).toEqual([]);
  });

  test("nothing typed in the field reaches the terminal, and Esc is not sent to it either", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await expect(page.locator("#state")).toHaveText("attached");
    await project(page, "alpha").locator(".name").dblclick();
    await page.keyboard.type("Never mind 123");
    await page.keyboard.press("Escape");
    await expect(field(page)).toHaveCount(0);
    await page.waitForTimeout(250);
    expect(await daemon.calls("pty_write")).toEqual([]);
    // The app's shortcuts stay out of it as well: no session was started.
    expect(await daemon.calls("create_session")).toEqual([]);
  });

  test("Esc cancels: the name stays and nothing is saved", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await project(page, "alpha").locator(".name").dblclick();
    await page.keyboard.type("Never mind");
    await page.keyboard.press("Escape");
    await expect(field(page)).toHaveCount(0);
    await expect(project(page, "alpha")).toHaveCount(1);
    expect(await daemon.calls("set_settings")).toEqual([]);
  });

  test("an empty name brings back the folder's own", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet, settings: { projectNames: { [ALPHA]: "Main app", [BETA]: "Second" } } });
    await expect(project(page, "Main app")).toHaveCount(1);
    await project(page, "Main app").locator(".name").dblclick();
    await expect(field(page)).toHaveValue("Main app");
    await field(page).fill("   ");
    await page.keyboard.press("Enter");
    await expect(project(page, "alpha")).toHaveCount(1);
    await expect(project(page, "Main app")).toHaveCount(0);
    expect((await daemon.savedSettings())?.projectNames).toEqual({ [BETA]: "Second" });
  });

  test("Enter without a change saves nothing", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await project(page, "beta").locator(".name").dblclick();
    await page.keyboard.press("Enter");
    await expect(field(page)).toHaveCount(0);
    await expect(project(page, "beta")).toHaveCount(1);
    expect(await daemon.calls("set_settings")).toEqual([]);
  });

  test("the pencil button renames too, and clicking away keeps the name", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await project(page, "beta").hover();
    await project(page, "beta").locator("button.rename").click();
    await expect(field(page)).toBeFocused();
    await page.keyboard.type("Second");
    await row(page, "scratch").locator(".head").click();
    await expect(field(page)).toHaveCount(0);
    await expect(project(page, "Second")).toHaveCount(1);
    expect((await daemon.savedSettings())?.projectNames).toEqual({ [BETA]: "Second" });
    await expect(project(page, "Second")).not.toHaveClass(/collapsed/);
  });

  test("the list refreshing does not disturb a name being typed", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet.filter((s) => !s.pane_of), settings: {} });
    await project(page, "alpha").locator(".name").dblclick();
    await page.keyboard.type("Half a na");
    await daemon.update("b1", { name: "renamed meanwhile" });
    await expect(row(page, "renamed meanwhile")).toHaveCount(1);
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue("Half a na");
    // A click in the field is not a click on the header.
    await field(page).click();
    await expect(page.locator("#sessions li.project.collapsed")).toHaveCount(0);
    await page.keyboard.type("me");
    await page.keyboard.press("Enter");
    await expect(project(page, "Half a name")).toHaveCount(1);
  });

  // Once a bug, see `reconcile` in src/main.ts.
  test("the list refreshing does not disturb a name being typed in a session with terminals opened elsewhere", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await expect(cells(page)).toHaveCount(3);
    await project(page, "alpha").locator(".name").dblclick();
    await page.keyboard.type("Half a na");
    await daemon.update("b1", { name: "renamed meanwhile" });
    await expect(row(page, "renamed meanwhile")).toHaveCount(1);
    await expect(field(page)).toBeFocused({ timeout: 1000 });
    await expect(field(page)).toHaveValue("Half a na");
  });

  test("Other can be given a name as well", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await project(page, "Other").locator(".name").dblclick();
    await page.keyboard.type("Loose ends");
    await page.keyboard.press("Enter");
    await expect(project(page, "Loose ends")).toHaveCount(1);
    expect((await daemon.savedSettings())?.projectNames).toEqual({ "": "Loose ends" });
  });

  test("a name given in another window shows up here", async ({ page }) => {
    const daemon = await openMain(page, seed);
    await daemon.emit("settings", { projectNames: { [BETA]: "From elsewhere" } });
    await expect(project(page, "From elsewhere")).toHaveCount(1);
  });
});

test.describe("session rows", () => {
  test("a row says what its session is and does", async ({ page }) => {
    const sessions = [
      shell("s1", { cwd: `${ALPHA}/src`, project: ALPHA, branch: "main", name: "sources" }),
      shell("s2", { cwd: ALPHA, project: ALPHA, command: "vim", name: "editing" }),
      claude("c1", { cwd: ALPHA, project: ALPHA }, { name: "fix the build", activity: "Bash: make test" }),
      claude("c2", { cwd: ALPHA, project: ALPHA, name: "idle one" }, { status: "idle" }),
      claude("c3", { cwd: ALPHA, project: ALPHA, name: "asking one" }, { waiting: "Allow Edit?" }),
      claude("c4", { cwd: ALPHA, project: ALPHA, name: "sleeping", running: false, pid: null }),
      shell("s3", { cwd: ALPHA, project: ALPHA, name: "stopped shell", running: false, pid: null }),
      shell("s4", { cwd: ALPHA, project: ALPHA, name: "trust", asking: "Do you trust this folder?" }),
    ];
    await openMain(page, { sessions });
    const says = async (title: string, sub: string, state: string) => {
      await expect(row(page, title).locator(".head .sub")).toHaveText(sub);
      await expect(row(page, title).locator(".head > .dot")).toHaveAttribute("data-state", state);
    };
    await says("sources", "~/projects/alpha/src ⎇ main", "running");
    await says("editing", "~/projects/alpha · vim", "running");
    await says("fix the build", "~/projects/alpha · Bash: make test", "busy");
    await says("idle one", "~/projects/alpha · your turn", "turn");
    await says("asking one", "~/projects/alpha · Allow Edit?", "approval");
    await says("sleeping", "~/projects/alpha · resumes claude", "stopped");
    await says("stopped shell", "~/projects/alpha · stopped", "stopped");
    await says("trust", "~/projects/alpha", "running");
    await expect(row(page, "asking one")).toHaveAttribute("data-attention", "asking");
    await expect(row(page, "trust")).toHaveAttribute("data-attention", "asking");
    await expect(row(page, "idle one")).toHaveAttribute("data-attention", "");
  });

  test("a session without a name is called after its folder", async ({ page }) => {
    await openMain(page, { sessions: [shell("s1", { cwd: `${ALPHA}/src` }), shell("s2", { cwd: HOME }), shell("s3", { cwd: "/" })] });
    await expect(page.locator("#sessions > li.session .head .title")).toHaveText(["src", "~", "/"]);
  });

  // Once a bug, see `describe` in src/main.ts.
  test("a session without a name is called after its folder, whatever its branch is called", async ({ page }) => {
    await openMain(page, { sessions: [shell("s1", { cwd: ALPHA, project: ALPHA, branch: "feature/login" })] });
    await expect(page.locator("#sessions > li.session .head .sub")).toHaveText("~/projects/alpha ⎇ feature/login");
    await expect(page.locator("#sessions > li.session .head .title")).toContainText("alpha", { timeout: 1000 });
  });

  test("model, context use and effort are shown, with a gauge that warns as it fills", async ({ page }) => {
    const usage = (context_tokens: number) => ({ model: "claude-fable-5-2", context_tokens, context_window: 1_000_000, effort: "high" });
    const daemon = await openMain(page, {
      sessions: [
        claude("c1", { name: "roomy" }, usage(293_607)),
        claude("c2", { name: "filling" }, usage(750_000)),
        claude("c3", { name: "full" }, usage(950_000)),
        claude("c4", { name: "unknown" }),
      ],
    });
    await expect(row(page, "roomy").locator(".meta")).toHaveText("fable-5-2 · 294k / 1M (29%) · high");
    await expect(row(page, "roomy").locator(".gauge")).toHaveAttribute("data-level", "ok");
    await expect(row(page, "roomy").locator(".gauge-fill")).toHaveCSS("width", /./);
    expect(await row(page, "roomy").locator(".gauge-fill").evaluate((n) => (n as HTMLElement).style.width)).toBe("29.4%");
    await expect(row(page, "filling").locator(".gauge")).toHaveAttribute("data-level", "high");
    await expect(row(page, "full").locator(".gauge")).toHaveAttribute("data-level", "full");
    await expect(row(page, "unknown").locator(".meta")).toBeHidden();
    await expect(row(page, "unknown").locator(".gauge")).toBeHidden();

    // The line is a setting.
    await daemon.emit("settings", { contextLine: false });
    await expect(row(page, "roomy").locator(".gauge")).toBeHidden();
    await expect(row(page, "roomy").locator(".meta")).toBeVisible();
  });

  test("the interface's text size scales everything but the terminals", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "one" })] });
    const sizes = () =>
      page.evaluate(() => ({
        title: document.querySelector<HTMLElement>("#sessions .session .title")!.getBoundingClientRect().height,
        sidebar: document.querySelector<HTMLElement>("#sidebar")!.getBoundingClientRect().width,
        status: document.querySelector<HTMLElement>("#status")!.getBoundingClientRect().height,
        cell: document.querySelector<HTMLElement>(".xterm-rows > div")!.getBoundingClientRect().height,
        right: document.querySelector<HTMLElement>("#terminals")!.getBoundingClientRect().right,
      }));
    const before = await sizes();
    await daemon.emit("settings", { uiFontSize: 18 });
    // Within a pixel: borders are rounded to whole pixels.
    const near = (got: number, want: number) => Math.abs(got - want) <= 1;
    await expect.poll(async () => near((await sizes()).sidebar, before.sidebar * 1.5)).toBe(true);
    const after = await sizes();
    expect(near(after.title, before.title * 1.5), `${after.title}`).toBe(true);
    expect(near(after.status, before.status * 1.5), `${after.status}`).toBe(true);
    // The terminal's text is its own setting, and it still ends at the window's edge.
    expect(after.cell).toBeCloseTo(before.cell, 1);
    expect(after.right).toBeCloseTo(before.right, 0);
    await expectFilled(page);

    await daemon.emit("settings", { uiFontSize: 12 });
    await expect.poll(async () => near((await sizes()).sidebar, before.sidebar)).toBe(true);
  });

  test("clicking a row shows its session, and the choice is remembered", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "one" }), shell("b", { name: "two" })] });
    await expect(row(page, "one")).toHaveClass(/active/);
    expect(await shownIds(page)).toEqual(["a"]);
    await row(page, "two").locator(".head").click();
    await expect(row(page, "two")).toHaveClass(/active/);
    await expect(row(page, "one")).not.toHaveClass(/active/);
    expect(await shownIds(page)).toEqual(["b"]);
    await expect.poll(async () => (await daemon.calls("attach")).map((c) => c.session)).toEqual(["a", "b"]);
    await expect(page.locator("#detail")).toHaveText("b · pid 100");

    await page.reload();
    await expect(row(page, "two")).toHaveClass(/active/);
    expect(await shownIds(page)).toEqual(["b"]);
  });

  test("the number keys go to sessions in the order they are listed", async ({ page }) => {
    await openMain(page, { sessions: fleet });
    await page.keyboard.press(shortcut("3"));
    await expect(row(page, "helper")).toHaveClass(/active/);
    await page.keyboard.press(shortcut("8"));
    await expect(row(page, "tmp")).toHaveClass(/active/);
    await page.keyboard.press(shortcut("9"));
    await expect(row(page, "tmp")).toHaveClass(/active/);
    await page.keyboard.press(shortcut("1"));
    await expect(row(page, "coordinator")).toHaveClass(/active/);
  });

  test("the + button starts a session in the folder of the one on screen and shows it", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { cwd: ALPHA, project: ALPHA, name: "one" })] });
    await page.locator("#new").click();
    await expect(page.locator("#sessions > li.session")).toHaveCount(2);
    expect(await daemon.calls("create_session")).toEqual([{ cwd: ALPHA, paneOf: null }]);
    await expect(page.locator("#sessions > li.session").nth(1)).toHaveClass(/active/);
    // The terminal comes up a moment after the row does.
    await expect.poll(() => shownIds(page)).toEqual(["t1"]);
    await expect(project(page, "alpha").locator(".count")).toHaveText("2");

    await page.keyboard.press(shortcut("t"));
    await expect(page.locator("#sessions > li.session")).toHaveCount(3);
    await expect.poll(() => shownIds(page)).toEqual(["t2"]);
  });

  test("with no sessions the window offers to start one", async ({ page }) => {
    const daemon = await openMain(page);
    await expect(page.locator("#state")).toHaveText("idle");
    await expect(page.locator("#empty")).toBeVisible();
    await page.locator("#new-empty").click();
    await expect(page.locator("#empty")).toBeHidden();
    expect(await daemon.calls("create_session")).toEqual([{ cwd: null, paneOf: null }]);
    await expect(cells(page)).toHaveCount(1);
    await expect(page.locator("#state")).toHaveText("attached");
  });

  test("closing an idle shell takes one click", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "one" }), shell("b", { name: "two" })] });
    await row(page, "one").locator(".head").hover();
    await row(page, "one").locator("button.close").click();
    await expect(row(page, "one")).toHaveCount(0);
    expect(await daemon.calls("close_session")).toEqual([{ session: "a" }]);
    // The next session takes its place on screen.
    await expect(row(page, "two")).toHaveClass(/active/);
    expect(await shownIds(page)).toEqual(["b"]);
  });

  test("closing a session with something running asks first, and closes its extra terminals first", async ({ page }) => {
    const daemon = await openMain(page, { sessions: fleet });
    const close = row(page, "coordinator").locator(".head button.close");
    await row(page, "coordinator").locator(".head").hover();
    await close.click();
    await expect(close).toHaveText("close?");
    expect(await daemon.calls("close_session")).toEqual([]);
    // Moving away takes the question back.
    await row(page, "tmp").locator(".head").hover();
    await expect(close).toHaveText("×");

    await row(page, "coordinator").locator(".head").hover();
    await close.click();
    await close.click();
    await expect(row(page, "coordinator")).toHaveCount(0);
    expect(await daemon.calls("close_session")).toEqual([{ session: "t1" }, { session: "t2" }, { session: "a1" }]);
    expect((await daemon.sessions()).map((s) => s.id)).not.toContain("t1");
  });

  test("a shell session with a busy extra terminal asks before closing too", async ({ page }) => {
    const daemon = await openMain(page, {
      sessions: [shell("a", { name: "one" }), shell("b", { pane_of: "a", command: "npm run dev" })],
    });
    const close = row(page, "one").locator(".head button.close");
    await row(page, "one").locator(".head").hover();
    await close.click();
    await expect(close).toHaveText("close?");
    expect(await daemon.calls("close_session")).toEqual([]);
  });
});

test.describe("sessions waiting on you", () => {
  const waiting = [
    claude("c1", { name: "working" }),
    claude("c2", { name: "finished" }, { status: "idle" }),
    claude("c3", { name: "asking" }, { waiting: "Allow Bash: rm -r build?" }),
  ];

  test("the chip counts them and goes to a question before a finished turn", async ({ page }) => {
    const daemon = await openMain(page, { sessions: waiting });
    await expect(page.locator("#waiting")).toHaveText("2 waiting");
    await page.locator("#waiting").click();
    await expect(row(page, "asking")).toHaveClass(/active/);
    await page.keyboard.press(shortcut("j"));
    await expect(row(page, "asking")).toHaveClass(/active/);

    await daemon.update("c3", { claude: { ...waiting[2].claude!, waiting: null } });
    await expect(page.locator("#waiting")).toHaveText("1 waiting");
    await page.keyboard.press(shortcut("j"));
    await expect(row(page, "finished")).toHaveClass(/active/);
    await daemon.update("c2", { claude: { ...waiting[1].claude!, status: "busy" } });
    await expect(page.locator("#waiting")).toBeHidden();
  });

  test("only questions badge the dock icon", async ({ page }) => {
    const daemon = await openMain(page, { sessions: waiting });
    const badge = async () => (await daemon.calls("plugin:window|set_badge_count")).at(-1)?.value;
    await expect.poll(badge).toBe(1);
    await daemon.update("c1", { asking: "Do you trust this folder?" });
    await expect.poll(badge).toBe(2);
    await daemon.setSessions([waiting[0], waiting[1]]);
    await expect.poll(badge).toBeUndefined();
  });

  test("a session that starts waiting while you look elsewhere notifies and is marked unread", async ({ page }) => {
    const daemon = await openMain(page, { sessions: [shell("a", { name: "here" }), claude("c1", { name: "builder" })] });
    await expect(row(page, "here")).toHaveClass(/active/);
    expect(await daemon.notifications()).toEqual([]);

    await daemon.update("c1", { claude: { ...claude("c1").claude!, waiting: "Allow Bash: make?" } });
    await expect.poll(() => daemon.notifications()).toEqual([{ title: "builder", body: "Allow Bash: make?" }]);

    await daemon.update("c1", { claude: { ...claude("c1").claude!, status: "busy" } });
    await daemon.update("c1", { claude: { ...claude("c1").claude!, status: "idle" } });
    await expect
      .poll(() => daemon.notifications())
      .toEqual([
        { title: "builder", body: "Allow Bash: make?" },
        { title: "builder", body: "Finished, waiting for you" },
      ]);
    await expect(row(page, "builder")).toHaveAttribute("data-attention", "unread");
    // Looking at it is reading it.
    await row(page, "builder").locator(".head").click();
    await expect(row(page, "builder")).toHaveAttribute("data-attention", "");
  });

  test("notifications can be turned off in the settings", async ({ page }) => {
    const daemon = await openMain(page, {
      sessions: [shell("a", { name: "here" }), claude("c1", { name: "builder" })],
      settings: { notifyAsking: false, notifyFinished: false },
    });
    await daemon.update("c1", { claude: { ...claude("c1").claude!, waiting: "Allow Bash: make?" } });
    await expect(row(page, "builder")).toHaveAttribute("data-attention", "asking");
    await daemon.update("c1", { claude: { ...claude("c1").claude!, status: "idle" } });
    await expect(row(page, "builder")).toHaveAttribute("data-attention", "unread");
    expect(await daemon.notifications()).toEqual([]);
  });
});

test.describe("subagents", () => {
  const agent = (id: string, status: "running" | "done", more = {}) => ({
    id,
    agent_type: "general-purpose",
    description: `task ${id}`,
    depth: 1,
    status,
    activity: null,
    tools: 0,
    ...more,
  });
  const withAgents = (agents: ReturnType<typeof agent>[]) => [claude("c1", { name: "lead" }, { agents })];
  const agents = (page: Page) => row(page, "lead").locator(".agent:not(.term)");

  test("a session's subagents are listed under it, finished ones folded away past five", async ({ page }) => {
    const done = Array.from({ length: 7 }, (_, i) => agent(`d${i + 1}`, "done"));
    await openMain(page, {
      sessions: withAgents([...done, agent("r1", "running", { activity: "Read: main.ts", tools: 12, depth: 2 })]),
    });
    await expect(agents(page).locator(".title")).toHaveText(["task d3", "task d4", "task d5", "task d6", "task d7", "task r1"]);
    await expect(row(page, "lead").locator(".folded")).toHaveText("2 earlier finished");
    await expect(row(page, "lead").locator(".clear")).toHaveText("Clear 7 finished");
    const running = agents(page).last();
    await expect(running).toHaveClass(/running/);
    await expect(running.locator(".sub")).toHaveText("general-purpose · Read: main.ts");
    await expect(running.locator(".count")).toHaveText("12");
    // One level deeper, one step further in.
    await expect(running).toHaveCSS("padding-left", "34px");

    // Clearing the finished ones leaves what is still running, also after a reload.
    await row(page, "lead").locator(".clear").click();
    await expect(agents(page).locator(".title")).toHaveText(["task r1"]);
    await page.reload();
    await expect(agents(page).locator(".title")).toHaveText(["task r1"]);
  });

  test("the subagents of a Claude in a split are listed under that split's line", async ({ page }) => {
    const daemon = await openMain(page, {
      sessions: [
        claude("c1", { name: "lead" }, { agents: [agent("m1", "running")] }),
        claude("s1", { pane_of: "c1", name: "side" }, { agents: [agent("x1", "running", { tools: 4 }), agent("x2", "done")] }),
        claude("s2", { pane_of: "c1", name: "quiet" }),
      ],
    });
    const lead = row(page, "lead");
    // The session's own subagent stays where it was, below the split terminals.
    await expect(lead.locator(":scope > ul.agents").last().locator(".title")).toHaveText(["task m1"]);
    // Each split's subagents follow its line; a split without any has nothing under it.
    await expect(lead.locator(":scope > ul.agents").first().locator(":scope > li.term .title")).toHaveText(["side", "quiet"]);
    const nested = lead.locator("li.term + li.nest .agent");
    await expect(nested.locator(".title")).toHaveText(["task x1", "task x2"]);
    await expect(lead.locator("li.nest")).toHaveCount(1);
    // One step further in than the session's own.
    await expect(nested.first()).toHaveCSS("padding-left", "34px");
    await expect(nested.first().locator(".count")).toHaveText("4");

    // Its transcript is asked for from the split's own terminal.
    await nested.first().click();
    await expect(page.locator("#feed")).toBeVisible();
    expect(await daemon.calls("follow")).toEqual([{ session: "s1", agent: "x1", onEvent: "<channel>" }]);

    // Clearing the split's finished ones leaves the session's own alone.
    await lead.locator("li.nest .clear").click();
    await expect(lead.locator("li.nest .agent .title")).toHaveText(["task x1"]);
    await expect(lead.locator(":scope > ul.agents").last().locator(".title")).toHaveText(["task m1"]);

    // When its last subagent goes, so does the space under the split.
    await daemon.update("s1", { claude: { session_id: "conversation-s1", name: null, status: "idle", waiting: null, activity: null, agents: [] } });
    await expect(lead.locator("li.nest")).toHaveCount(0);
  });

  test("six or more subagents of several types are listed under a heading per type", async ({ page }) => {
    const kinds = (page: Page) => row(page, "lead").locator("li.kind");
    const mixed = [
      agent("i1", "running", { agent_type: "ios-developer" }),
      agent("t1", "done", { agent_type: "test-runner" }),
      agent("i2", "done", { agent_type: "ios-developer", depth: 2 }),
      agent("e1", "running", { agent_type: null }),
      agent("t2", "done", { agent_type: "test-runner" }),
    ];
    const daemon = await openMain(page, { sessions: withAgents(mixed) });
    // Five are one plain list, in the order they started.
    await expect(agents(page).locator(".title")).toHaveText(["task i1", "task t1", "task i2", "task e1", "task t2"]);
    await expect(kinds(page)).toHaveCount(0);

    const six = [...mixed, agent("i3", "running", { agent_type: "ios-developer", activity: "Bash: xcodebuild" })];
    const info = { session_id: "conversation-c1", name: null, status: "working", waiting: null, activity: null };
    await daemon.update("c1", { claude: { ...info, agents: six } });
    await expect(kinds(page).locator(".name")).toHaveText(["ios-developer", "test-runner", "agent"]);
    await expect(kinds(page).locator(".count")).toHaveText(["2 of 3 running", "2", "1 of 1 running"]);
    await expect(agents(page).locator(".title")).toHaveText(["task i1", "task i2", "task i3", "task t1", "task t2", "task e1"]);
    // The heading names the type, so the line under an agent only says what it is doing.
    await expect(agents(page).nth(2).locator(".sub")).toHaveText("Bash: xcodebuild");
    const lefts = await agents(page).evaluateAll((items) => items.map((i) => (i as HTMLElement).style.paddingLeft));
    expect(new Set(lefts).size).toBe(1);

    // A heading folds its agents away, and stays folded through updates.
    await kinds(page).first().click();
    await expect(kinds(page).first()).toHaveClass(/collapsed/);
    await expect(agents(page).locator(".title")).toHaveText(["task t1", "task t2", "task e1"]);
    await daemon.update("c1", { claude: { ...info, agents: six.map((a) => ({ ...a, tools: 1 })) } });
    await expect(agents(page).locator(".title")).toHaveText(["task t1", "task t2", "task e1"]);
    // Folded, it still says when one of its agents asks for something.
    await daemon.update("c1", { claude: { ...info, waiting: "permission", waiting_agent: "i3", agents: six } });
    await expect(kinds(page).first()).toHaveAttribute("data-attention", "asking");
    await kinds(page).first().click();
    await expect(kinds(page).first()).toHaveAttribute("data-attention", "");
    await expect(agents(page)).toHaveCount(6);

    // One type needs no heading.
    await daemon.update("c1", { claude: { ...info, agents: six.map((a) => ({ ...a, agent_type: "ios-developer" })) } });
    await expect(kinds(page)).toHaveCount(0);
    await expect(agents(page)).toHaveCount(6);
  });

  test("grouping subagents by type can be turned off in Settings", async ({ page }) => {
    const types = ["a", "b", "a", "b", "a", "b"];
    const sessions = withAgents(types.map((t, i) => agent(`r${i}`, "running", { agent_type: t })));
    await openMain(page, { sessions, settings: { groupAgents: false } });
    await expect(agents(page).locator(".title")).toHaveText(["task r0", "task r1", "task r2", "task r3", "task r4", "task r5"]);
    await expect(row(page, "lead").locator("li.kind")).toHaveCount(0);
  });

  test("clicking a subagent opens its transcript, and a message for it goes through the coordinator", async ({ page }) => {
    const daemon = await openMain(page, {
      sessions: withAgents([agent("r1", "running", { tools: 3 })]),
      feeds: {
        r1: [
          { kind: "prompt", text: "Find the flaky test", time: null },
          { kind: "tool", id: "u1", name: "Bash", summary: "Bash: cargo test", input: "cargo test", time: null },
          { kind: "result", id: "u1", text: "2 failed", error: true },
          { kind: "text", text: "Two tests fail.", time: null },
        ],
      },
    });
    await expect(page.locator("#feed")).toBeHidden();
    await agents(page).first().click();
    await expect(page.locator("#feed")).toBeVisible();
    expect(await daemon.calls("follow")).toEqual([{ session: "c1", agent: "r1", onEvent: "<channel>" }]);
    await expect(page.locator("#feed-title")).toHaveText("task r1");
    await expect(page.locator("#feed-sub")).toHaveText("general-purpose · running · 3 tool calls");
    await expect(page.locator("#feed-body .entry.prompt .body")).toHaveText("Find the flaky test");
    await expect(page.locator("#feed-body .entry.tool")).toHaveClass(/failed/);
    await expect(page.locator("#feed-body .entry.text")).toHaveText("Two tests fail.");
    await expect(agents(page).first()).toHaveClass(/selected/);

    // More arrives while it is open.
    await daemon.sendFeed({ type: "feed", reset: false, entries: [{ kind: "text", text: "Fixing the first.", time: null }] });
    await expect(page.locator("#feed-body .entry.text")).toHaveText(["Two tests fail.", "Fixing the first."]);

    await page.locator("#feed-input").fill("Skip the second one");
    await page.keyboard.press("Enter");
    await expect(page.locator("#feed-input")).toHaveValue("");
    const [sent] = await daemon.calls("send_input");
    expect(sent.session).toBe("c1");
    expect(sent.text).toContain("agent id r1");
    expect(sent.text).toMatch(/\n\nSkip the second one$/);

    // Esc closes it while the focus is in it.
    await page.keyboard.press("Escape");
    await expect(page.locator("#feed")).toBeHidden();
    expect(await daemon.calls("unfollow")).toHaveLength(1);
  });
});

test.describe("lessons", () => {
  const sessions = [claude("a1", { cwd: ALPHA, project: ALPHA, name: "coordinator" }), shell("o1", { cwd: `${HOME}/scratch`, name: "scratch" })];
  const dialog = (page: Page) => page.locator("dialog#lessons");
  const open = async (page: Page) => {
    await project(page, "alpha").hover();
    await project(page, "alpha").locator("button.lessons").click();
    await expect(dialog(page)).toBeVisible();
  };

  test("a project's lessons can be changed, removed and added to", async ({ page }) => {
    const daemon = await openMain(page, { sessions, lessons: { [ALPHA]: ["Run the unit tests only.", "Do not push."] } });
    await open(page);
    // Opening the list does not fold the project.
    await expect(project(page, "alpha")).not.toHaveClass(/collapsed/);
    expect(await daemon.calls("lessons_read")).toEqual([{ project: ALPHA }]);
    await expect(dialog(page).locator("h2")).toHaveText("Lessons · alpha");
    const fields = dialog(page).locator("textarea");
    await expect(fields).toHaveCount(2);
    await expect(fields.first()).toHaveValue("Run the unit tests only.");
    await expect(dialog(page).locator(".none")).toBeHidden();

    await fields.first().fill("Run make test-unit;\n  not make test.");
    await dialog(page).locator("li").nth(1).locator(".remove").click();
    await dialog(page).locator("button.add").click();
    await expect(fields.last()).toBeFocused();
    // Typing here reaches neither the terminal nor the app's shortcuts.
    await page.keyboard.type("Ask before deleting a branch.");
    await page.keyboard.press("Enter");
    await dialog(page).locator("button.add").click();
    await dialog(page).locator("button.primary").click();

    await expect(dialog(page)).toHaveCount(0);
    expect(await daemon.calls("lessons_write")).toEqual([
      { project: ALPHA, lessons: ["Run make test-unit; not make test.", "Ask before deleting a branch."] },
    ]);
    expect(await daemon.calls("pty_write")).toEqual([]);

    // What was saved is what opens next time.
    await open(page);
    await expect(dialog(page).locator("textarea")).toHaveCount(2);
  });

  test("Cancel and Esc save nothing, and an empty list says so", async ({ page }) => {
    const daemon = await openMain(page, { sessions });
    await open(page);
    await expect(dialog(page).locator(".none")).toBeVisible();
    await dialog(page).locator("button.add").click();
    await page.keyboard.type("half a thought");
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await open(page);
    await expect(dialog(page).locator("textarea")).toHaveCount(0);
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await daemon.calls("lessons_write")).toEqual([]);
  });

  test("a list that cannot be saved stays open and says why", async ({ page }) => {
    const daemon = await openMain(page, { sessions, lessons: { [ALPHA]: ["Do not push."] } });
    await open(page);
    await daemon.fail("lessons_write", "cannot write lessons.md: read-only");
    await dialog(page).locator("button.primary").click();
    await expect(dialog(page).locator(".error")).toHaveText("cannot write lessons.md: read-only");
    await expect(dialog(page)).toBeVisible();
  });

  test("sessions outside a repository have no lessons", async ({ page }) => {
    await openMain(page, { sessions });
    await expect(project(page, "alpha").locator("button.lessons")).toHaveCount(1);
    await expect(project(page, "Other").locator("button.lessons")).toHaveCount(0);
  });
});
