/**
 * Todo extension with non-blocking completion nudges.
 *
 * The agent manages a task list via the `todo` tool (add / list / set-status /
 * remove / clear). Statuses: todo | pending | done. The list is stored in tool
 * result details (not external files), so it is automatically correct for the
 * current branch — forking or navigating the session tree restores the state
 * as of that point in history.
 *
 * A persistent widget below the editor shows the list whenever it is non-empty.
 * It starts collapsed to a single summary row; `/todos show` expands it to the
 * list and `/todos hide` collapses it again.
 *
 * On `agent_settled`, if any todo is still incomplete (todo or pending) and no
 * other "wait" is active (no running subagent, no pending reminder, etc.), the
 * extension injects a follow-up message nudging the agent to verify which
 * todos are actually done (toggle them) and continue the rest. This catches
 * the common case where a local model stops mid-work or forgets to mark work
 * done.
 *
 * Cross-extension coordination uses the pi.events bus:
 *   wait:active      { source, id }  — something is being waited on
 *   wait:done        { source, id }  — the wait ended
 *   todo:replace     { source, items, ctx } — replace the whole list atomically
 *   todo:nudge-reset { source } — re-arm the nudge: a new work iteration began
 * Any extension that represents a wait should emit the first two so the todo
 * nudge stays silent while the agent is legitimately blocked (sources seen so
 * far: "reminder-hook", "subagent"). The third is for an extension that owns
 * a plan and needs the list to match it exactly instead of asking the model to
 * re-type it. The fourth is for a workflow extension that hands the agent new
 * work without touching the list (gated-goal relaying reviewer feedback): the
 * incomplete set is unchanged, so the de-duplication would swallow the nudge
 * forever. See snapshot.ts for the read model and event contracts both sides
 * share.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	buildTodos,
	readTodoSnapshot,
	type Todo,
	type TodoReplaceEvent,
	type TodoSettledEvent,
	type TodoStatus,
	TODO_REPLACE_EVENT,
	TODO_SETTLED_EVENT,
	TODO_STATE_ENTRY,
	TODO_NUDGE_RESET_EVENT,
} from "./snapshot.ts";
import { openTodosPanel } from "./panel.ts";

interface TodoDetails {
	action: string;
	todos: Todo[];
	nextId: number;
	error?: string;
}

const StatusSchema = StringEnum(["todo", "pending", "done"] as const, {
	description: "New status for the todo item. 'todo' = not started, 'pending' = in progress / blocked, 'done' = complete.",
});

const TodoParams = Type.Object({
	action: StringEnum(["list", "add", "set", "remove", "clear"] as const, {
		description: "list: show all. add: create (needs text). set: change status (needs id, status). remove: delete (needs id). clear: empty the list.",
	}),
	text: Type.Optional(Type.String({ description: "Todo text (for add)." })),
	id: Type.Optional(Type.Number({ description: "Todo id (for set / remove)." })),
	status: Type.Optional(StatusSchema),
});

// pi 1.5 tool-param inference degrades Optional(StringEnum) params to {};
// validate against the known statuses at runtime instead of trusting the
// inferred type.
const TODO_STATUSES: readonly TodoStatus[] = ["todo", "pending", "done"];

const STATUS_GLYPH: Record<TodoStatus, string> = {
	todo: "○",
	pending: "◐",
	done: "✓",
};

function isIncomplete(t: Todo): boolean {
	return t.status !== "done";
}

// pi's interactive mode renders at most 10 lines per string-array widget and,
// beyond that, bluntly cuts the tail ("... (widget truncated)"). Stay under the
// cap: 1 header + up to 9 items, or 1 header + 8 items + 1 summary when folded.
// The TUI widget keeps the same ceiling even though a component widget is not
// capped by pi, because the widget sits between the conversation and the
// editor and every row it takes is a row of conversation the user loses.
const MAX_WIDGET_LINES = 10;
/** Smallest useful folded widget: header + 2 items + summary. */
const MIN_WIDGET_LINES = 4;
/** Share of the terminal's rows the widget may take. */
const WIDGET_ROW_SHARE = 0.25;

/** Line budget for the widget on a terminal `rows` tall: about a quarter of
 * the screen, clamped to [MIN_WIDGET_LINES, MAX_WIDGET_LINES]. Unknown height
 * gets the full cap. Pure — exported for tests. */
export function widgetBudget(rows: number | undefined): number {
	if (!rows || !Number.isFinite(rows) || rows <= 0) return MAX_WIDGET_LINES;
	return Math.max(MIN_WIDGET_LINES, Math.min(MAX_WIDGET_LINES, Math.floor(rows * WIDGET_ROW_SHARE)));
}

/** Which items a size-capped widget should show, and what got folded away.
 * Pure — keep exported for tests. */
export function chooseWidgetWindow(
	todos: Todo[],
	maxItems: number,
): { visible: Todo[]; hiddenDone: number; hiddenEarlier: number } {
	// Fold `done` items first (least actionable — the header already counts
	// them), then the earliest items, so the latest incomplete work stays
	// visible. When only done items exist, keep the latest ones so the round's
	// results remain readable.
	const incomplete = todos.filter(isIncomplete);
	const done = todos.filter((t) => t.status === "done");
	const keepIncomplete = Math.min(incomplete.length, maxItems);
	const keepDone = Math.min(done.length, maxItems - keepIncomplete);
	// slice(-0) would copy the whole array — guard both zero cases.
	const keepInc = keepIncomplete > 0 ? incomplete.slice(-keepIncomplete) : [];
	const keepDn = keepDone > 0 ? done.slice(-keepDone) : [];
	const keep = new Set([...keepInc, ...keepDn].map((t) => t.id));
	return {
		visible: todos.filter((t) => keep.has(t.id)), // original order
		hiddenDone: done.length - keepDone,
		hiddenEarlier: incomplete.length - keepIncomplete,
	};
}

const DIM = "\x1b[2m";
const UNDIM = "\x1b[22m";

/** Widget lines for a todo list, budgeted to `maxLines` (clamped to
 * [3, MAX_WIDGET_LINES]: header + 1 item + summary is the floor). */
export function widgetLines(todos: Todo[], maxLines: number = MAX_WIDGET_LINES): string[] {
	const budget = Math.max(3, Math.min(MAX_WIDGET_LINES, Math.floor(maxLines)));
	const done = todos.filter((t) => t.status === "done").length;
	const lines: string[] = [`Todos (${done}/${todos.length})`];
	let visible = todos;
	let folded: ReturnType<typeof chooseWidgetWindow> | undefined;
	if (todos.length > budget - 1) {
		folded = chooseWidgetWindow(todos, budget - 2); // -2: header + summary
		visible = folded.visible;
	}
	for (const t of visible) {
		const mark = STATUS_GLYPH[t.status];
		const text = t.status === "done" ? `${DIM}${t.text}${UNDIM}` : t.text;
		lines.push(`${mark} #${t.id} ${text}`);
	}
	if (folded) {
		const parts: string[] = [];
		if (folded.hiddenDone > 0) parts.push(`${folded.hiddenDone} done`);
		if (folded.hiddenEarlier > 0) parts.push(`${folded.hiddenEarlier} earlier`);
		lines.push(`${DIM}… ${parts.join(", ")} hidden — /todos for all${UNDIM}`);
	}
	return lines;
}

const SHOW_HINT = "/todos show";
/** Narrowest item fragment worth showing in the collapsed row. */
const MIN_COLLAPSED_ITEM = 8;

/** The one row the widget shows while collapsed (the default, and after
 * `/todos hide`): the counts, the item in progress (first `pending`, else
 * first `todo`), and how to expand. With a `width`, the counts and the hint
 * stay whole and the item text gives way; a row too narrow for a useful item
 * fragment drops it. Without one (non-TUI), nothing is clipped. Pure —
 * exported for tests. */
export function collapsedLine(todos: Todo[], width?: number): string {
	const done = todos.filter((t) => t.status === "done").length;
	const head = `Todos (${done}/${todos.length})`;
	const tail = `${DIM} · ${SHOW_HINT}${UNDIM}`;
	const current = todos.find((t) => t.status === "pending") ?? todos.find((t) => t.status === "todo");
	const item = current ? ` · ${STATUS_GLYPH[current.status]} #${current.id} ${current.text}` : "";
	if (width === undefined) return head + item + tail;
	const room = width - visibleWidth(head) - visibleWidth(tail);
	if (!item || room < MIN_COLLAPSED_ITEM) return truncateToWidth(head + tail, width, "…");
	return head + truncateToWidth(item, room, "…") + tail;
}

/** Terminal rows of the TUI widget: the height-budgeted lines, each clipped to
 * one row with `…` and indented by one column like pi's own string widgets.
 * A string-array widget goes through pi's word-wrapping Text, so one long item
 * could take several rows; clipping keeps rows == lines. `collapsed` (the
 * default, until `/todos show`) renders the single `collapsedLine` row. Pure —
 * exported for tests. */
export function widgetRows(todos: Todo[], width: number, rows: number | undefined, collapsed = false): string[] {
	const pad = width > 2 ? 1 : 0;
	const inner = Math.max(0, width - pad * 2);
	const indent = " ".repeat(pad);
	if (collapsed) return [indent + collapsedLine(todos, inner)];
	return widgetLines(todos, widgetBudget(rows)).map((line) => indent + truncateToWidth(line, inner, "…"));
}

/** What `/todos <args>` asks for. Pure — exported for tests. */
export type TodosCommand = { type: "panel" } | { type: "hide" } | { type: "show" } | { type: "usage"; arg: string };

export function parseTodosArgs(args: string | undefined): TodosCommand {
	const arg = (args ?? "").trim().toLowerCase();
	if (arg === "") return { type: "panel" };
	if (arg === "hide") return { type: "hide" };
	if (arg === "show") return { type: "show" };
	return { type: "usage", arg };
}

const TODOS_ARGS: AutocompleteItem[] = [
	{ value: "show", label: "show", description: "Expand the todo widget to the list" },
	{ value: "hide", label: "hide", description: "Collapse the todo widget to one row" },
];

/** Argument completions for `/todos`. Pure — exported for tests. */
export function todosArgCompletions(prefix: string): AutocompleteItem[] | null {
	const p = prefix.trim().toLowerCase();
	const matches = TODOS_ARGS.filter((o) => o.value.startsWith(p));
	return matches.length > 0 ? matches : null;
}

export default function (pi: ExtensionAPI) {
	const baseDir = dirname(fileURLToPath(import.meta.url));

	// Co-locate this extension's skill with its code; register it so pi loads
	// the SKILL.md without a separate skills/ entry.
	pi.on("resources_discover", () => ({
		skillPaths: [join(baseDir, "SKILL.md")],
	}));

	let todos: Todo[] = [];
	let nextId = 1;
	// The widget starts collapsed to one row so the list never crowds out the
	// conversation; `/todos show` expands it and `/todos hide` collapses it
	// again. A display preference of this extension instance, not session
	// state — it is not persisted, and pi re-creates extensions on launch and on
	// every session switch, so each of those starts collapsed again.
	let collapsed = true;
	// Signature of the incomplete set at the last nudge, to de-dup repeated
	// nudges when nothing changed. Empty = nothing nudged yet.
	let lastNudgeSignature = "";

	// Active waits from other extensions (subagent, reminder-hook, ...).
	const activeWaits = new Set<string>(); // `${source}:${id}`

	const reconstructState = (ctx: ExtensionContext) => {
		const snapshot = readTodoSnapshot(ctx);
		todos = snapshot.todos;
		nextId = snapshot.nextId;
		renderWidget(ctx);
	};

	const renderWidget = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (todos.length === 0) {
			ctx.ui.setWidget("todo", undefined, { placement: "belowEditor" });
			return;
		}
		if (ctx.mode !== "tui") {
			// RPC and other UIs take string arrays only (factories are dropped).
			ctx.ui.setWidget("todo", collapsed ? [collapsedLine(todos)] : widgetLines(todos), { placement: "belowEditor" });
			return;
		}
		// A component, not a string array: it reads the terminal height on
		// every render (so a resize re-budgets it) and never wraps an item.
		const snapshot = todos.map((t) => ({ ...t }));
		const asRow = collapsed;
		ctx.ui.setWidget(
			"todo",
			(tui) => ({
				render: (width: number) => widgetRows(snapshot, width, tui.terminal?.rows, asRow),
				invalidate: () => {},
			}),
			{ placement: "belowEditor" },
		);
	};

	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	// Cross-extension active-wait protocol.
	pi.events.on("wait:active", (data) => {
		const { source, id } = (data ?? {}) as { source?: string; id?: string };
		if (source && id) activeWaits.add(`${source}:${id}`);
	});
	pi.events.on("wait:done", (data) => {
		const { source, id } = (data ?? {}) as { source?: string; id?: string };
		if (source && id) activeWaits.delete(`${source}:${id}`);
	});

	// Atomic whole-list replacement, for extensions that own a plan (gated-goal
	// freezing one). Asking the model to "now add these todos" instead appends
	// to whatever it already wrote down, producing duplicate work. The new list
	// is persisted as a session entry so it
	// survives restarts and branch navigation like a tool result would.
	pi.events.on(TODO_REPLACE_EVENT, (data) => {
		const { items, ctx } = (data ?? {}) as Partial<TodoReplaceEvent>;
		if (!Array.isArray(items) || !ctx) return;
		const snapshot = buildTodos(items);
		todos = snapshot.todos;
		nextId = snapshot.nextId;
		pi.appendEntry(TODO_STATE_ENTRY, snapshot);
		resetNudgeSig();
		renderWidget(ctx);
	});

	// A workflow extension starting a new work iteration re-arms the nudge. The
	// agent has fresh reasons to look at the list even though the incomplete
	// set did not change, which is exactly what the de-duplication keys on.
	pi.events.on(TODO_NUDGE_RESET_EVENT, () => resetNudgeSig());

	// The nudge: if the agent settles with incomplete todos and nothing is being
	// waited on, push it to verify/continue.
	pi.on("agent_settled", async (_event, ctx) => {
		const settle = (disposition: TodoSettledEvent["disposition"]) => {
			pi.events.emit(TODO_SETTLED_EVENT, { disposition, ctx } satisfies TodoSettledEvent);
		};
		// An active external wait outranks a finished list: a completion that is
		// still waiting on a subagent or a reminder is not a completion yet, so
		// the workflow must stay where it is instead of starting its review.
		// Waits converge (subagent and reminder-hook both emit wait:done when
		// they end, which delivers a follow-up and settles again), so this cannot
		// park a workflow permanently.
		if (activeWaits.size > 0) {
			settle("wait");
			return; // legitimately waiting — stay silent
		}
		const incomplete = todos.filter(isIncomplete);
		if (incomplete.length === 0) {
			lastNudgeSignature = "";
			settle("review");
			return;
		}
		// Avoid nudge loops: if the set of incomplete ids hasn't changed since the
		// last nudge, the agent already saw it and chose to stop. Don't spam.
		const sig = incomplete.map((t) => t.id).sort().join(",");
		const countSig = `${incomplete.length}|${sig}`;
		if (countSig === lastNudgeSignature) {
			settle("review");
			return;
		}
		lastNudgeSignature = countSig;

		const list = incomplete
			.map((t) => `  [${t.status}] #${t.id} ${t.text}`)
			.join("\n");
		const nudge =
			`⏫ ${incomplete.length} todo(s) still incomplete:\n${list}\n\n` +
			`First verify which of these are actually finished (a common mistake is ` +
			`completing work but forgetting to mark it done) — toggle finished ones ` +
			`via todo({action:"set", id:<n>, status:"done"}). Then continue any ` +
			`genuinely unfinished work, or report what is blocking you.`;
		if (ctx.hasUI) {
			ctx.ui.notify(`${incomplete.length} todos incomplete — nudging agent`, "warning");
		}
		pi.sendUserMessage(nudge, { deliverAs: "followUp" });
		settle("continue");
	});

	// Reset the de-dup signature whenever the list changes, so a fresh stop
	// after progress nudges again.
	const resetNudgeSig = () => {
		lastNudgeSignature = "";
	};

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description: [
			"Manage a task list. Statuses: todo (not started), pending (in progress / blocked), done.",
			"A one-row summary widget below the editor shows the list while non-empty (the user can expand it).",
			"Actions: list, add (text), set (id, status), remove (id), clear.",
			"Mark items done as soon as their work is finished — a nudge fires if the agent stops with incomplete todos.",
		].join("\n"),
		parameters: TodoParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			let error: string | undefined;
			switch (params.action) {
				case "list":
					break;

				case "add": {
					if (!params.text?.trim()) {
						error = "text required for add";
						break;
					}
					todos.push({ id: nextId++, text: params.text.trim(), status: "todo" });
					resetNudgeSig();
					break;
				}

				case "set": {
					if (params.id === undefined) {
						error = "id required for set";
						break;
					}
					if (!params.status) {
						error = "status required for set";
						break;
					}
					const t = todos.find((x) => x.id === params.id);
					if (!t) {
						error = `#${params.id} not found`;
						break;
					}
					const status = TODO_STATUSES.find((s) => s === params.status);
					if (!status) {
						error = "status must be todo, pending, or done";
						break;
					}
					t.status = status;
					resetNudgeSig();
					break;
				}

				case "remove": {
					if (params.id === undefined) {
						error = "id required for remove";
						break;
					}
					const before = todos.length;
					todos = todos.filter((x) => x.id !== params.id);
					if (todos.length === before) error = `#${params.id} not found`;
					resetNudgeSig();
					break;
				}

				case "clear": {
					todos = [];
					nextId = 1;
					resetNudgeSig();
					break;
				}

				default:
					error = `unknown action: ${params.action}`;
			}

			renderWidget(ctx);

			const text = error
				? `Error: ${error}`
				: params.action === "list"
					? todos.length
						? todos.map((t) => `[${t.status}] #${t.id}: ${t.text}`).join("\n")
						: "No todos"
					: `ok (${params.action}) — ${todos.length} todo(s), ${todos.filter((t) => t.status === "done").length} done`;

			return {
				content: [{ type: "text", text }],
				details: { action: params.action, todos: todos.map((t) => ({ ...t })), nextId, error } as TodoDetails,
			};
		},
	});

	pi.registerCommand("todos", {
		description: "Show all todos in a scrollable popup; /todos show expands the one-row widget to the list, /todos hide collapses it",
		getArgumentCompletions: (prefix: string) => todosArgCompletions(prefix),
		handler: async (args, ctx) => {
			const command = parseTodosArgs(args);
			if (command.type === "usage") {
				ctx.ui.notify(`Unknown /todos argument "${command.arg}" — use /todos, /todos hide, or /todos show`, "warning");
				return;
			}
			if (command.type === "hide" || command.type === "show") {
				collapsed = command.type === "hide";
				renderWidget(ctx);
				ctx.ui.notify(
					collapsed ? "Todo widget collapsed to one row — /todos show to expand" : "Todo widget expanded",
					"info",
				);
				return;
			}
			if (todos.length === 0) {
				ctx.ui.notify("No todos", "info");
				return;
			}
			// Older versions rendered this command as a second below-editor widget,
			// which hit the same core 10-line widget cap. Clear any such widget, then
			// open the focused popup (same pattern as /subagents and /reminders).
			ctx.ui.setWidget("todo-cmd", undefined, { placement: "belowEditor" });
			if (!ctx.hasUI || ctx.mode !== "tui") {
				ctx.ui.notify(widgetLines(todos).join("\n"), "info");
				return;
			}
			await openTodosPanel(ctx, () => todos);
		},
	});
}
