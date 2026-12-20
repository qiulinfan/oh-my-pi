import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { cfgDisplayWorkDetail } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { getWorkDetail, setWorkDetail } from "@oh-my-pi/pi-coding-agent/session/transcript/work-detail";
import { createRoot, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const releases: (() => void)[] = [];

function findPicker(node: UiNode): UiNode {
	if (node.kind === "picker") return node;
	for (const child of node.children()) {
		const found = findPicker(child);
		if (found.kind === "picker") return found;
	}
	return node;
}

beforeAll(() => {
	initTheme();
});

afterEach(() => {
	for (const release of releases.splice(0)) release();
	setWorkDetail("standard");
});

function boundSettings(overrides: Record<string, unknown> = {}): Settings {
	const settings = Settings.isolated(overrides);
	releases.push(bindEffects(settings));
	return settings;
}

describe("--work-detail", () => {
	it("parses each mode and records any other value as a usage error", () => {
		expect(parseArgs(["--work-detail", "compact"]).workDetail).toBe("compact");
		expect(parseArgs(["--work-detail=verbose", "hi"])).toMatchObject({ workDetail: "verbose", messages: ["hi"] });
		const bogus = parseArgs(["--work-detail", "loud"]);
		expect(bogus.workDetail).toBeUndefined();
		expect(bogus.invalidFlagValues).toEqual([expect.stringContaining('Invalid --work-detail value: "loud"')]);
	});
});

describe("display.workDetail", () => {
	it("re-describes existing tool rows when the session's mode changes", () => {
		const settings = boundSettings();
		const call = new ToolCall({ id: "call-1", name: "write", args: { path: "a.ts", content: "x\ny" } });
		createRoot(dispose => {
			const node = ToolBlock({ call }) as UiNode;
			try {
				expect(untrack(node.props)).toMatchObject({ status: "pending", collapsed: false });
				// What `--work-detail compact` and the composer chip do: a runtime override.
				cfgDisplayWorkDetail.override(settings, "compact");
				expect(untrack(node.props)).toMatchObject({ collapsed: true, preview: "none" });
			} finally {
				dispose();
			}
		});
	});

	it("applies a composer-picker choice to this session only; a /settings choice then takes over", () => {
		const settings = boundSettings();
		const ctx = createInteractiveModeContext({ settings });
		const controller = new SelectorController(ctx);

		controller.showWorkDetailSelector();
		const view = (ctx.showEditorAreaDialog as unknown as { mock: { results: { value: { node: UiNode } }[] } }).mock
			.results[0]?.value.node;
		if (!view) throw new Error("Expected the work-detail picker to be shown");
		// Activating a row (Enter, a click) picks it.
		bubbleEvent(pathTo([view], findPicker(view)), { type: "activate", key: "picker", item: "compact" });
		expect(getWorkDetail()).toBe("compact");
		expect(cfgDisplayWorkDetail.provenance(settings)).toBe("runtime");

		// The settings panel writes the persisted layer, then reports the change.
		cfgDisplayWorkDetail.set(settings, "verbose");
		expect(getWorkDetail()).toBe("compact");
		controller.handleSettingsPanelChange(cfgDisplayWorkDetail.id, "verbose");
		expect(getWorkDetail()).toBe("verbose");
	});

	it("keeps an approved session-only cfg:// write after it is reported as applied", () => {
		const settings = boundSettings();
		const ctx = createInteractiveModeContext({ settings });
		const controller = new SelectorController(ctx);

		// cfg-protocol's non-save path: override the leaf, then report through the shared `applied` host.
		cfgDisplayWorkDetail.override(settings, "verbose");
		controller.handleSettingChange(cfgDisplayWorkDetail.id, cfgDisplayWorkDetail.get(settings));
		expect(cfgDisplayWorkDetail.get(settings)).toBe("verbose");
		expect(getWorkDetail()).toBe("verbose");
	});
});
