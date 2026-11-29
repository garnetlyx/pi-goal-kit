import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import activate, {
	chooseWidgetWindow,
	collapsedLine,
	parseTodosArgs,
	todosArgCompletions,
	widgetBudget,
	widgetLines,
	widgetRows,
} from "../extensions/todo/index.ts";
import { panelInput, windowRange, wrapSelected } from "../extensions/todo/panel.ts";
import { TODO_STATE_ENTRY, type Todo } from "../extensions/todo/snapshot.ts";
import { makeHarness } from "./harness.ts";

const mk = (n: number, doneIds: number[] = []): Todo[] =>
	Array.from({ length: n }, (_, i) => ({
		id: i + 1,
		text: `task ${i + 1}`,
		status: doneIds.includes(i + 1) ? "done" : "todo",
	}));

const clean = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const idsOf = (lines: string[]): number[] =>
	lines.slice(1, -1).map((l) => parseInt(clean(l).match(/#(\d+)/)![1], 10));

describe("chooseWidgetWindow", () => {
	it("keeps everything when the list fits", () => {
		const w = chooseWidgetWindow(
			[
				{ id: 1, text: "a", status: "todo" },
				{ id: 2, text: "b", status: "done" },
				{ id: 3, text: "c", status: "pending" },
			],
			3,
		);
		expect(w.visible.map((t) => t.id)).toEqual([1, 2, 3]);
		expect(w.hiddenDone).toBe(0);
		expect(w.hiddenEarlier).toBe(0);
	});

	it("folds done items before earliest incomplete ones", () => {
		// 10 items, done = 1,4,7 → incomplete = 2,3,5,6,8,9,10 (7 items).
		// Budget 6: drop all 3 done first, then the earliest incomplete (#2).
		const w = chooseWidgetWindow(mk(10, [1, 4, 7]), 6);
		expect(w.visible.map((t) => t.id)).toEqual([3, 5, 6, 8, 9, 10]);
		expect(w.hiddenDone).toBe(3);
		expect(w.hiddenEarlier).toBe(1);
	});

	it("keeps original order among survivors", () => {
		const w = chooseWidgetWindow(mk(10, [1, 4, 7]), 8);
		const ids = w.visible.map((t) => t.id);
		expect([...ids].sort((a, b) => a - b)).toEqual(ids);
	});

	it("keeps the latest done items when only done remains", () => {
		const w = chooseWidgetWindow(mk(12, Array.from({ length: 12 }, (_, i) => i + 1)), 8);
		expect(w.visible.map((t) => t.id)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
		expect(w.hiddenDone).toBe(4);
		expect(w.hiddenEarlier).toBe(0);
	});

	it("handles a zero keep-done budget without leaking items (slice(-0) trap)", () => {
		// 20 done + 20 incomplete, budget 8 → keepDone must be exactly 0,
		// not the whole done slice.
		const w = chooseWidgetWindow(mk(40, Array.from({ length: 20 }, (_, i) => i + 1)), 8);
		expect(w.visible.map((t) => t.id)).toEqual([33, 34, 35, 36, 37, 38, 39, 40]);
		expect(w.hiddenDone).toBe(20);
		expect(w.hiddenEarlier).toBe(12);
	});
});

describe("widgetLines", () => {
	it("renders short lists whole with no fold summary", () => {
		const lines = widgetLines(mk(5, [2]));
		expect(lines).toHaveLength(6);
		expect(lines[0]).toBe("Todos (1/5)");
		expect(lines.some((l) => clean(l).includes("hidden"))).toBe(false);
	});

	it("fits exactly 9 items at the cap", () => {
		const lines = widgetLines(mk(9));
		expect(lines).toHaveLength(10);
		expect(lines.some((l) => clean(l).includes("hidden"))).toBe(false);
	});

	it("never exceeds pi's 10-line widget cap, whatever the list", () => {
		for (let n = 0; n <= 60; n++) {
			for (let d = 0; d <= n; d++) {
				const lines = widgetLines(mk(n, Array.from({ length: d }, (_, i) => (i % Math.max(1, n)) + 1)));
				expect(lines.length, `n=${n} d=${d}`).toBeLessThanOrEqual(10);
			}
		}
	});

	it("folds done first, then earliest, with a summary pointing at /todos", () => {
		const lines = widgetLines(mk(12, [1, 2, 3]));
		expect(lines).toHaveLength(10);
		// incomplete = 4..12 (9 items) → keep latest 8, drop #4
		expect(idsOf(lines)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
		const summary = clean(lines[lines.length - 1]);
		expect(summary).toContain("3 done");
		expect(summary).toContain("1 earlier");
		expect(summary).toContain("/todos for all");
	});

	it("empty list renders just the header", () => {
		expect(widgetLines([])).toEqual(["Todos (0/0)"]);
	});
});

describe("widgetBudget", () => {
	it("takes about a quarter of the terminal, clamped to [4, 10]", () => {
		expect(widgetBudget(12)).toBe(4);
		expect(widgetBudget(24)).toBe(6);
		expect(widgetBudget(32)).toBe(8);
		expect(widgetBudget(40)).toBe(10);
		expect(widgetBudget(120)).toBe(10);
	});

	it("falls back to the full cap when the height is unknown", () => {
		expect(widgetBudget(undefined)).toBe(10);
		expect(widgetBudget(0)).toBe(10);
		expect(widgetBudget(Number.NaN)).toBe(10);
	});
});

describe("widgetLines budget", () => {
	it("folds to the given budget, keeping header and summary", () => {
		const lines = widgetLines(mk(12, [1, 2, 3]), 6);
		expect(lines).toHaveLength(6);
		// incomplete = 4..12 → keep latest 4
		expect(idsOf(lines)).toEqual([9, 10, 11, 12]);
		expect(clean(lines[5])).toContain("3 done, 5 earlier hidden");
	});

	it("clamps a budget below 3 or above the pi cap", () => {
		expect(widgetLines(mk(20), 1)).toHaveLength(3);
		expect(widgetLines(mk(20), 50)).toHaveLength(10);
	});
});

describe("widgetRows", () => {
	const long: Todo[] = [
		{ id: 1, text: "实现一个非常长的待办事项描述，用来验证在窄终端里不会换行占用多行屏幕空间".repeat(3), status: "todo" },
		{ id: 2, text: "short", status: "done" },
		{ id: 3, text: "x".repeat(500), status: "pending" },
	];

	it("clips every line to one terminal row of the given width", () => {
		for (const width of [3, 10, 40, 80]) {
			const rows = widgetRows(long, width, 40);
			expect(rows).toHaveLength(4);
			for (const r of rows) expect(visibleWidth(r), `width=${width}`).toBeLessThanOrEqual(width);
		}
		expect(clean(widgetRows(long, 40, 40)[1])).toMatch(/…$/);
	});

	it("budgets rows by terminal height", () => {
		expect(widgetRows(mk(30), 80, 24)).toHaveLength(6);
		expect(widgetRows(mk(30), 80, 100)).toHaveLength(10);
		expect(widgetRows(mk(3), 80, 16)).toHaveLength(4);
	});
});

describe("collapsedLine", () => {
	const list: Todo[] = [
		{ id: 1, text: "done one", status: "done" },
		{ id: 2, text: "first open", status: "todo" },
		{ id: 3, text: "在做的这一条非常长，".repeat(10), status: "pending" },
	];

	it("shows counts, the in-progress item, and the expand hint", () => {
		const line = clean(collapsedLine(list, 60));
		expect(line.startsWith("Todos (1/3) · ◐ #3 在做的这一条")).toBe(true);
		expect(line.endsWith(" · /todos show")).toBe(true);
		expect(visibleWidth(line)).toBeLessThanOrEqual(60);
	});

	it("falls back to the first todo when nothing is pending, and to no item when all done", () => {
		const noPending = list.map((t) => (t.status === "pending" ? { ...t, status: "todo" as const } : t));
		expect(clean(collapsedLine(noPending, 80))).toContain("○ #2 first open");
		const allDone = list.map((t) => ({ ...t, status: "done" as const }));
		expect(clean(collapsedLine(allDone, 80))).toBe("Todos (3/3) · /todos show");
	});

	it("drops the item before the hint on a narrow row, and never exceeds the width", () => {
		expect(clean(collapsedLine(list, 30))).toBe("Todos (1/3) · /todos show");
		for (const w of [1, 5, 12, 20, 26, 40]) {
			expect(visibleWidth(collapsedLine(list, w)), `w=${w}`).toBeLessThanOrEqual(w);
		}
	});

	it("is unclipped without a width (non-TUI)", () => {
		expect(clean(collapsedLine(list))).toBe(`Todos (1/3) · ◐ #3 ${list[2].text} · /todos show`);
	});
});

describe("widgetRows collapsed", () => {
	it("renders exactly one row whatever the list or terminal size", () => {
		for (const [w, r] of [[80, 40], [40, 12], [3, 5]] as const) {
			const rows = widgetRows(mk(30, [1, 2]), w, r, true);
			expect(rows).toHaveLength(1);
			expect(visibleWidth(rows[0])).toBeLessThanOrEqual(w);
		}
	});
});

describe("/todos arguments", () => {
	it("parses panel, show, hide, and rejects the rest", () => {
		expect(parseTodosArgs("")).toEqual({ type: "panel" });
		expect(parseTodosArgs(undefined)).toEqual({ type: "panel" });
		expect(parseTodosArgs(" Show ")).toEqual({ type: "show" });
		expect(parseTodosArgs("hide")).toEqual({ type: "hide" });
		expect(parseTodosArgs("all")).toEqual({ type: "usage", arg: "all" });
	});

	it("completes show and hide by prefix", () => {
		expect(todosArgCompletions("")?.map((c) => c.value)).toEqual(["show", "hide"]);
		expect(todosArgCompletions("s")?.map((c) => c.value)).toEqual(["show"]);
		expect(todosArgCompletions("H")?.map((c) => c.value)).toEqual(["hide"]);
		expect(todosArgCompletions("x")).toBeNull();
	});
});

describe("widget display mode", () => {
	type Widget = string[] | ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;

	function rig(mode: "tui" | "rpc") {
		const todos: Todo[] = mk(6, [1]).map((t, i) => (i === 2 ? { ...t, status: "pending" } : t));
		const entry = { type: "custom", customType: TODO_STATE_ENTRY, data: { todos, nextId: 7 } };
		let widget: Widget;
		const notes: string[] = [];
		const ctx = {
			sessionManager: { getSessionId: () => "s", getBranch: () => [entry] },
			cwd: "/tmp/project",
			hasUI: true,
			mode,
			ui: {
				notify: (m: string) => notes.push(m),
				setWidget: (key: string, content: Widget) => {
					if (key === "todo") widget = content;
				},
			},
		};
		const h = makeHarness(ctx);
		activate(h.pi as any);
		const rows = (): string[] => {
			if (typeof widget !== "function") return widget ?? [];
			return widget({ terminal: { rows: 40 } }, {}).render(80).map(clean);
		};
		const run = (args: string) => h.commands.get("todos")!.handler(args, ctx);
		const tool = (params: Record<string, unknown>) => h.tools.get("todo")!.execute("c", params, undefined, undefined, ctx);
		return { h, rows, run, tool, notes };
	}

	it("starts collapsed to one row; /todos show expands, /todos hide collapses", async () => {
		const { h, rows, run, notes } = rig("tui");
		await h.fire("session_start");
		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toBe(" Todos (1/6) · ◐ #3 task 3 · /todos show");

		await run("show");
		expect(rows()).toHaveLength(7);
		expect(rows()[0]).toBe(" Todos (1/6)");
		expect(notes.at(-1)).toContain("expanded");

		await run("hide");
		expect(rows()).toHaveLength(1);
		expect(notes.at(-1)).toContain("/todos show");
	});

	it("keeps the chosen mode when the list changes", async () => {
		const { h, rows, run, tool } = rig("tui");
		await h.fire("session_start");
		await run("show");
		await tool({ action: "add", text: "seven" });
		expect(rows()).toHaveLength(8);
		expect(rows()[0]).toBe(" Todos (1/7)");

		await run("hide");
		await tool({ action: "set", id: 3, status: "done" });
		expect(rows()).toEqual([" Todos (2/7) · ○ #2 task 2 · /todos show"]);
	});

	it("an unknown argument changes nothing and explains the usage", async () => {
		const { h, rows, run, notes } = rig("tui");
		await h.fire("session_start");
		await run("all");
		expect(rows()).toHaveLength(1);
		expect(notes.at(-1)).toContain("/todos show");
	});

	it("non-TUI modes get the collapsed row as a string array", async () => {
		const { h, rows, run } = rig("rpc");
		await h.fire("session_start");
		expect(rows()).toEqual([collapsedLine(mk(6, [1]).map((t, i) => (i === 2 ? { ...t, status: "pending" as const } : t)))]);
		await run("show");
		expect(rows()).toHaveLength(7);
	});
});

describe("wrapSelected", () => {
	it("wraps the full text when it fits the row budget", () => {
		const rows = wrapSelected("a ".repeat(30).trim(), 20, 10);
		expect(rows.length).toBeGreaterThan(1);
		expect(rows.join(" ").replace(/\s+/g, " ").trim()).toBe("a ".repeat(30).trim());
		for (const r of rows) expect(visibleWidth(r)).toBeLessThanOrEqual(20);
	});

	it("clips to maxRows and marks the tail with …", () => {
		const rows = wrapSelected("x".repeat(200), 20, 3);
		expect(rows).toHaveLength(3);
		expect(rows[2]).toMatch(/…/);
		for (const r of rows) expect(visibleWidth(r)).toBeLessThanOrEqual(20);
	});
});

describe("panelInput", () => {
	it("decodes navigation keys", () => {
		expect(panelInput("\x1b[A")).toEqual({ type: "move", delta: -1 });
		expect(panelInput("\x1b[B")).toEqual({ type: "move", delta: 1 });
		expect(panelInput("k")).toEqual({ type: "move", delta: -1 });
		expect(panelInput("j")).toEqual({ type: "move", delta: 1 });
		expect(panelInput("\x1b[5~")).toEqual({ type: "page", delta: -1 });
		expect(panelInput("\x1b[6~")).toEqual({ type: "page", delta: 1 });
		expect(panelInput("\x1b[H")).toEqual({ type: "home" });
		expect(panelInput("\x1b[F")).toEqual({ type: "end" });
	});

	it("closes on esc, q, ctrl+c, and enter", () => {
		for (const key of ["\x1b", "q", "Q", "\r", "\n"]) {
			expect(panelInput(key)).toEqual({ type: "close" });
		}
	});

	it("ignores unrelated keys", () => {
		expect(panelInput("x")).toEqual({ type: "none" });
	});
});

describe("panel windowRange", () => {
	it("clamps at both ends and centers the cursor", () => {
		expect(windowRange(0, 20, 8)).toEqual({ start: 0, end: 8 });
		expect(windowRange(19, 20, 8)).toEqual({ start: 12, end: 20 });
		expect(windowRange(10, 20, 8)).toEqual({ start: 6, end: 14 });
	});

	it("handles empty and short lists", () => {
		expect(windowRange(0, 0, 8)).toEqual({ start: 0, end: 0 });
		expect(windowRange(3, 5, 8)).toEqual({ start: 0, end: 5 });
	});
});
