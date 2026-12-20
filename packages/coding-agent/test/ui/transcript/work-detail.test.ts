/**
 * Work-detail fold behavior of the transcript: the one-line texts a folded row
 * carries (`folded-line`), the mode and per-row toggle epochs (`work-detail`),
 * and a user run's head under each mode. Ported from the old native-node
 * work-detail tests; cases that only existed for the removed row-renderer
 * parity and the TSP `toggle` keypaths are not repeated.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools";
import "../../../src/ui/tools";
import "../../../src/ui/styles/transcript/exec-run";
import {
	currentToggle,
	getWorkDetail,
	rowExpanded,
	setWorkDetail,
	type WorkDetail,
	workDetailEpoch,
} from "../../../src/session/transcript/work-detail";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import "../../../src/ui/styles/transcript/read-group";
import { ReadGroup, ReadGroupBlock } from "../../../src/ui/transcript/read-group";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { commandSummary, firstErrorLine, liveThoughtPreview } from "../../../src/ui/transcript/folded-line";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));
afterEach(() => setWorkDetail("standard"));

describe("work-detail mode: live thought preview", () => {
	const THREE_PARAGRAPHS = "**Plan** the fix\nwith detail\n\nCheck the parser\nthen the lexer\n\nNow the third";

	test("previews the latest finished paragraph's first line, per paragraph", () => {
		expect(liveThoughtPreview(THREE_PARAGRAPHS)).toBe("Check the parser");
		// Tokens of the unfinished third paragraph do not move it; finishing that paragraph does.
		expect(liveThoughtPreview(`${THREE_PARAGRAPHS} keeps growing`)).toBe("Check the parser");
		expect(liveThoughtPreview(`${THREE_PARAGRAPHS} keeps growing\n\nFourth`)).toBe("Now the third keeps growing");
	});

	test("previews a first paragraph's ended first line, emphasis dropped, before any paragraph finishes", () => {
		expect(liveThoughtPreview("**Weighing** options\nstill in")).toBe("Weighing options");
		expect(liveThoughtPreview("no line has ended")).toBe("");
	});
});

describe("work-detail mode: folded head lines", () => {
	test("a command's head is its first non-blank line, with an ellipsis when more follow", () => {
		expect(commandSummary("\n  npm   test\nnpm run lint")).toBe("npm test …");
		expect(commandSummary("npm test")).toBe("npm test");
		expect(commandSummary("  \n ")).toBeUndefined();
	});

	test("a failure's head is its first error line, one line and without the Error: prefix", () => {
		expect(firstErrorLine("\nError: upstream refused\tthe query\nstack line 1\nstack line 2")).toBe(
			"upstream refused the query",
		);
		expect(firstErrorLine("\n \n")).toBeUndefined();
	});
});

describe("work-detail mode: toggles", () => {
	test("a row's toggle holds until the mode changes, and wins over the mode and the host", () => {
		const toggle = { expanded: true, epoch: workDetailEpoch() };
		expect(currentToggle(toggle)).toBe(true);
		expect(rowExpanded(toggle, false)).toBe(true);
		expect(rowExpanded({ expanded: false, epoch: workDetailEpoch() }, true)).toBe(false);

		setWorkDetail("verbose");
		expect(currentToggle(toggle)).toBeUndefined();
		expect(rowExpanded(toggle, false)).toBe(true); // verbose opens it
		setWorkDetail("compact");
		expect(rowExpanded(toggle, false)).toBe(false);
		expect(rowExpanded(toggle, true)).toBe(true); // host expansion (Ctrl+O)
	});

	test("setWorkDetail reports whether the mode changed", () => {
		expect(setWorkDetail("standard")).toBe(false);
		expect(setWorkDetail("compact")).toBe(true);
		expect(getWorkDetail()).toBe("compact");
	});
});

describe("work-detail mode: user runs", () => {
	function head(run: ExecRun): Record<string, unknown> {
		const env = corpusEnvironment("dark");
		setCurrentTheme(loadThemeSync("dark"));
		const tree = createRoot(() => ExecRunBlock({ run }));
		if (!isUiNode(tree)) throw new Error("exec run block must be one node");
		return (describeTree(tree, env) as { p: Record<string, unknown> }).p;
	}
	function run(): ExecRun {
		const exec = new ExecRun({ kind: "bash", source: "npm test\nnpm run lint", excluded: false });
		exec.setComplete(0, false, { output: "ok" });
		return exec;
	}

	test("a `!` run follows the mode like a tool row: compact folds it to its command, verbose opens it", () => {
		expect(head(run())).toMatchObject({ collapsed: true, preview: "children" });
		expect(head(run()).target).toBeUndefined();

		setWorkDetail("compact" satisfies WorkDetail);
		const folded = run();
		expect(head(folded)).toMatchObject({
			collapsed: true,
			preview: "none",
			target: "npm test …",
			targetKind: "command",
		});
		folded.toggle(false);
		expect(head(folded)).toMatchObject({ collapsed: false });
		expect(head(folded).target).toBeUndefined();

		setWorkDetail("verbose");
		expect(head(run())).toMatchObject({ collapsed: false });
	});
});

describe("work-detail mode: tool rows", () => {
	function props(call: ToolCall): Record<string, unknown> {
		const env = corpusEnvironment("dark");
		setCurrentTheme(loadThemeSync("dark"));
		const tree = createRoot(() => ToolBlock({ call }));
		if (!isUiNode(tree)) throw new Error("tool block must be one node");
		return (describeTree(tree, env) as { p: Record<string, unknown> }).p;
	}
	const WRITE_ARGS = {
		path: "src/a.ts",
		content: Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join("\n"),
	};

	test("compact folds a streaming write to its head line, and verbose opens it", () => {
		setWorkDetail("compact");
		const call = new ToolCall({ id: "w1", name: "write", args: WRITE_ARGS });
		expect(props(call)).toMatchObject({ status: "pending", collapsed: true });
		setWorkDetail("verbose");
		expect(props(call)).toMatchObject({ collapsed: false });
		call.dispose();
	});

	test("a row's own toggle holds until the mode changes", () => {
		setWorkDetail("compact");
		const call = new ToolCall({ id: "w2", name: "write", args: WRITE_ARGS });
		call.toggle(false);
		expect(props(call)).toMatchObject({ collapsed: false });
		setWorkDetail("verbose");
		setWorkDetail("compact");
		expect(props(call)).toMatchObject({ collapsed: true });
		call.dispose();
	});

	test("compact's folded bash row names its command in the head; an open one leaves it to the body", () => {
		setWorkDetail("compact");
		const call = new ToolCall({ id: "b1", name: "bash", args: { command: "\n  npm   test\nnpm run lint" } });
		call.setArgsComplete();
		expect(props(call)).toMatchObject({ collapsed: true, target: "npm test …", targetKind: "command" });
		call.toggle(false);
		expect(props(call).target).toBeUndefined();
		setWorkDetail("standard");
		expect(props(call).target).toBeUndefined();
		call.dispose();
	});

	test("compact shows a folded failure's first error line in its head", () => {
		const failed = (mode: WorkDetail) => {
			setWorkDetail(mode);
			const call = new ToolCall({ id: `f-${mode}`, name: "lookup_thing", args: { q: "x" } });
			call.setArgsComplete();
			call.setExecutionStarted();
			call.updateResult(
				{ content: [{ type: "text", text: "\nError: upstream refused\tthe query\nstack line 1" }], isError: true },
				false,
			);
			const out = props(call);
			call.dispose();
			return out;
		};
		expect(failed("compact")).toMatchObject({ status: "error", collapsed: true, note: "upstream refused the query" });
		expect(failed("standard").note).toBeUndefined();
	});
});

describe("work-detail mode: read groups", () => {
	function group(): ReadGroup {
		const reads = new ReadGroup();
		for (const [i, file] of ["/tmp/a.ts", "/tmp/b.ts"].entries()) {
			reads.updateArgs({ path: file }, `read-${i}`);
			reads.updateResult({ content: [{ type: "text", text: "line 1\nline 2" }] }, false, `read-${i}`);
		}
		return reads;
	}
	function props(reads: ReadGroup): Record<string, unknown> {
		const env = corpusEnvironment("dark");
		setCurrentTheme(loadThemeSync("dark"));
		const tree = createRoot(() => ReadGroupBlock({ group: reads })());
		if (!isUiNode(tree)) throw new Error("read group block must be one node");
		return (describeTree(tree, env) as { p: Record<string, unknown> }).p;
	}

	test("compact folds a multi-file read group to its head line; a toggle opens it", () => {
		expect(props(group())).toMatchObject({ collapsible: false });
		setWorkDetail("compact");
		const reads = group();
		expect(props(reads)).toMatchObject({ collapsible: true, collapsed: true, preview: "none" });
		reads.toggle("", false);
		expect(props(reads)).toMatchObject({ collapsed: false });
	});
});
