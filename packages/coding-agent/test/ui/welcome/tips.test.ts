import { describe, expect, it } from "bun:test";
import { tipText } from "../../../src/ui/welcome/tips";

const style = { preset: "unicode", platform: "darwin" } as const;

describe("tipText", () => {
	it("draws a tip's backticked command as a code span, without the backticks", () => {
		expect(tipText("Type `/` at the start of your prompt", style)).toEqual([
			{ t: "Type " },
			{ t: "/", s: "code" },
			{ t: " at the start of your prompt" },
		]);
	});

	it("keeps code spans beside links and a plain tip as a string", () => {
		expect(tipText("Run `omp` then [docs](https://omp.sh)", style)).toEqual([
			{ t: "Run " },
			{ t: "omp", s: "code" },
			{ t: " then " },
			{ t: "docs", s: "link", href: "https://omp.sh" },
		]);
		expect(tipText("Plain tip", style)).toBe("Plain tip");
	});
});
