import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("--service-tier", () => {
	async function fixture() {
		const auth = await AuthStorage.create(":memory:");
		return { auth, registry: new ModelRegistry(auth) };
	}

	async function readTiers(cwd: string, options: CreateAgentSessionOptions) {
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			...options,
		});
		try {
			return session.serviceTierByFamily;
		} finally {
			await session.dispose();
		}
	}

	it("parses supported OpenAI tiers without leaking the value into the prompt", () => {
		const parsed = parseArgs(["--service-tier=flex", "hello"]);

		expect(parsed.serviceTier).toBe("flex");
		expect(parsed.messages).toEqual(["hello"]);
	});

	it("rejects unsupported tiers", () => {
		expect(() => parseArgs(["--service-tier", "fast"])).toThrow(
			'Invalid --service-tier value: "fast". Expected one of: none, auto, default, flex, scale, priority, ultrafast.',
		);
	});

	it("maps none to an explicit OpenAI service-tier omission", async () => {
		const { auth, registry } = await fixture();
		try {
			const options = await buildSessionOptions(
				parseArgs(["--service-tier", "none"]),
				[],
				SessionManager.inMemory(),
				registry,
				Settings.isolated(),
			);
			expect(options.openAIServiceTier).toBeNull();
		} finally {
			auth.close();
		}
	});

	it("overrides the OpenAI tier without changing other families", async () => {
		const { auth, registry } = await fixture();
		try {
			const tiers = await readTiers(process.cwd(), {
				modelRegistry: registry,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({ "tier.anthropic": "priority", "tier.devin": "priority" }),
				openAIServiceTier: "flex",
			});
			expect(tiers).toEqual({ openai: "flex", anthropic: "priority", devin: "priority" });
		} finally {
			auth.close();
		}
	});

	it("persists the OpenAI override on resume without changing other families", async () => {
		await using dir = await TempDir.create("omp-service-tier-resume-");
		const { auth, registry } = await fixture();
		const open = () => SessionManager.open(dir.join("session.jsonl"), dir.path());
		try {
			const seed = await open();
			seed.appendServiceTierChange({ openai: "priority", anthropic: "priority", google: "flex" });
			await seed.flush();
			await seed.close();
			const expected = { openai: "flex", anthropic: "priority", google: "flex" } as const;
			for (const openAIServiceTier of ["flex", undefined] as const) {
				const tiers = await readTiers(dir.path(), {
					modelRegistry: registry,
					sessionManager: await open(),
					settings: Settings.isolated(),
					openAIServiceTier,
				});
				expect(tiers).toEqual(expected);
			}
		} finally {
			auth.close();
		}
	});

	describe("--model speed suffix", () => {
		const opus = "anthropic/claude-opus-4-5";
		afterEach(() => vi.restoreAllMocks());

		async function startup(model: string, config: Record<string, string> = {}) {
			const { auth, registry } = await fixture();
			auth.keys.setRuntime("anthropic", "test-key");
			const settings = Settings.isolated(config);
			try {
				const options = await buildSessionOptions(
					parseArgs(["--model", model]),
					[],
					SessionManager.inMemory(),
					registry,
					settings,
				);
				const tiers = await readTiers(process.cwd(), { ...options, modelRegistry: registry, settings });
				return { id: options.model?.id, thinking: options.thinkingLevel, tiers };
			} finally {
				auth.close();
			}
		}

		it.each([
			["after a level", `${opus}:low:fast`, {}, ThinkingLevel.Low, { anthropic: "priority" }],
			["abbreviated, before a level", `${opus}:fa:low`, {}, ThinkingLevel.Low, { anthropic: "priority" }],
			[
				"std clears only the model's family",
				`${opus}:std`,
				{ "tier.anthropic": "priority", "tier.openai": "flex" },
				undefined,
				{ openai: "flex" },
			],
		] as const)("sets the startup model's family tier: %s", async (_name, model, config, thinking, tiers) => {
			expect(await startup(model, config)).toEqual({ id: "claude-opus-4-5", thinking, tiers });
		});

		it("refuses a speed the model cannot run", async () => {
			vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
				throw new Error(`exited with ${code}`);
			});
			vi.spyOn(console, "error").mockImplementation(() => {});
			await expect(startup(`${opus}:ultrafast`)).rejects.toThrow("exited with 1");
		});
	});
});

// omp gui's Fast switch starts sessions with `--fast`; it must reach only a model whose
// provider realizes the priority tier, and never put priority on another family.
describe("--fast", () => {
	it("puts the final model's family on priority only when that model realizes it", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const options = await buildSessionOptions(
				parseArgs(["--fast", "hello"]),
				[],
				SessionManager.inMemory(),
				new ModelRegistry(authStorage),
				Settings.isolated(),
			);
			const resolve = options.resolveServiceTierByFamily;
			expect(resolve).toBeDefined();
			const anthropic = getBundledModels("anthropic")[0];
			expect(resolve?.(anthropic)).toEqual({ anthropic: "priority" });
			const without = getBundledModels("mistral")[0];
			expect(resolve?.(without)).toEqual({});
		} finally {
			authStorage.close();
		}
	});
});
