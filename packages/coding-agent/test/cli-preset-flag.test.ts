import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as path from "node:path";

import { runBun } from "./helpers/Ucodingagen30";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

async function launch(args: string[]): Promise<{ exitCode: number; stderr: string }> {
	using dir = TempDir.createSync("omp-preset-flag-");
	return runBun([cliEntry, "--no-session", ...args], dir.path());
}

describe("--model-preset launch option", () => {
	it("takes one value and reserves the flag against same-named extensions", () => {
		const extensionFlags = new Map([["model-preset", { type: "string" as const }]]);
		const args = parseArgs(["--model-preset", "deep", "hello"], extensionFlags);
		expect(args).toMatchObject({ modelPreset: "deep", messages: ["hello"], unrecognizedFlags: [] });
		expect(args.unknownFlags.has("model-preset")).toBe(false);
	});

	it("rejects a flag-looking preset value", () => {
		const args = parseArgs(["--model-preset", "--profile", "work"]);
		expect(args.invalidFlagValues).toContain("--model-preset requires a preset name.");
	});

	it("rejects a bare --model-preset launch with a usage exit", async () => {
		const result = await launch(["-p", "hello", "--model-preset"]);
		expect(result.exitCode, result.stderr).toBe(2);
		expect(result.stderr).toContain("--model-preset requires a preset name.");
	}, 30_000);
});
