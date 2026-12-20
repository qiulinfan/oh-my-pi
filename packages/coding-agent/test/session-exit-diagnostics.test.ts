import { afterEach, describe, expect, it, vi } from "bun:test";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, createSyntheticToolResultMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { createSessionTeardown } from "@oh-my-pi/pi-coding-agent/modes/session-teardown";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	describePendingToolCalls,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	restoreTerminatedBashJobs,
	SESSION_EXIT_CUSTOM_TYPE,
	sessionExitFollowsLastMessage,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { readSessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../src/session/session-manager.ts");
const ARGS = { command: "bun run check:ts" };
const PENDING = { toolCallId: "toolu_repro", toolName: "bash", args: ARGS };

const pendingAssistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "toolCall", id: "toolu_repro", name: "bash", arguments: ARGS }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: Date.now(),
};

const toolResult = (toolCallId: string, toolName: string, text: string, isError = false) => ({
	role: "toolResult" as const,
	toolCallId,
	toolName,
	content: [{ type: "text" as const, text }],
	isError,
	timestamp: Date.now(),
});

function appendExit(sm: SessionManager, kind = "process_exit", extra: Record<string, unknown> = {}) {
	sm.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
		reason: kind === "normal" ? "manual exit" : "exit",
		kind,
		recordedAt: "2026-07-11T02:20:08.800Z",
		...extra,
	});
}

/** In-memory session with a user turn followed by `assistant` (omit with `null`). */
function turn(assistant: AssistantMessage | null = pendingAssistant): SessionManager {
	const sm = SessionManager.inMemory();
	sm.appendMessage({ role: "user", content: "inspect the file", timestamp: Date.now() });
	if (assistant) sm.appendMessage(assistant);
	return sm;
}

describe("session exit diagnostics", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function setup(prefix: string): Promise<{ dir: TempDir; modelRegistry: ModelRegistry }> {
		const dir = TempDir.createSync(prefix);
		tempDir = dir;
		authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		return { dir, modelRegistry: new ModelRegistry(authStorage) };
	}

	function createSession(sessionManager: SessionManager, modelRegistry: ModelRegistry): Agent {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		return agent;
	}

	async function startPendingTool(agent: Agent): Promise<void> {
		agent.emitExternalEvent({ type: "message_end", message: pendingAssistant });
		await Promise.resolve();
		agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "toolu_repro",
			toolName: "bash",
			args: ARGS,
		});
		await Promise.resolve();
	}

	/** dispose() releases the in-memory transcript, so exit markers are read back from disk. */
	async function readPersistedExit(sessionManager: SessionManager, dir: TempDir): Promise<unknown> {
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const reopened = await SessionManager.open(sessionFile, dir.path());
		const exitEntry = reopened
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE);
		await reopened.close();
		if (exitEntry?.type !== "custom") throw new Error("Expected session exit marker");
		return exitEntry.data;
	}

	it("records a durable tool start marker and shutdown diagnostic before a pending result exists", async () => {
		const { dir, modelRegistry } = await setup("pi-session-exit-");
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		await startPendingTool(createSession(sessionManager, modelRegistry));

		const marker = sessionManager
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE);
		if (marker?.type !== "custom") throw new Error("Expected tool execution start marker");
		expect(marker.data).toMatchObject(PENDING);
		expect(collectPendingToolCalls(sessionManager.getBranch())).toMatchObject([PENDING]);
		expect(describePendingToolCalls(sessionManager.getBranch())).toContain("bun run check:ts");

		await session!.dispose();
		session = undefined;
		expect(await readPersistedExit(sessionManager, dir)).toMatchObject({
			reason: "dispose",
			kind: "normal",
			pendingToolCalls: [PENDING],
		});
	});

	it("signal teardown persists the postmortem reason, not the generic dispose", async () => {
		const { dir, modelRegistry } = await setup("pi-session-exit-signal-");
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		await startPendingTool(createSession(sessionManager, modelRegistry));
		const activeSession = session!;

		// Mirror InteractiveMode.init(): the postmortem "session-teardown" callback runs first on
		// SIGTERM and calls dispose(); without reason threading the exit entry would say "dispose".
		const teardown = createSessionTeardown({
			getDraftText: () => "",
			beginDispose: () => activeSession.beginDispose(),
			saveDraft: async () => {},
			disposeSession: reason => activeSession.dispose({ reason }),
		});
		await teardown(postmortem.Reason.SIGTERM);
		session = undefined;

		expect(await readPersistedExit(sessionManager, dir)).toMatchObject({ reason: "sigterm", kind: "signal" });
	});

	/** A store in a fresh temp dir, and AgentSessions over its session files answering from a mock model. */
	async function openStore(prefix: string) {
		tempDir = TempDir.createSync(prefix);
		const dir = tempDir.path();
		authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		/**
		 * `abortSettlesLate`: the agent ends the turn a teardown aborts only once the session
		 * has stopped listening to it. In a real omp the abort crosses the agent loop and the
		 * provider stream first, and a teardown with no terminal left to write to gets there
		 * sooner.
		 */
		const open = (
			manager: SessionManager,
			responses: (MockResponse | (() => MockResponse))[],
			options: { abortSettlesLate?: boolean; streamFn?: StreamFn } = {},
		) => {
			const mock = createMockModel({ responses });
			const agent = new Agent({
				getApiKey: (target: Model) => `${target.provider}-test-key`,
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
				streamFn: options.streamFn ?? mock.stream,
			});
			if (options.abortSettlesLate) {
				const stoppedListening = Promise.withResolvers<void>();
				const subscribe = agent.subscribe.bind(agent);
				vi.spyOn(agent, "subscribe").mockImplementation(listener => {
					const unsubscribe = subscribe(listener);
					return () => {
						unsubscribe();
						stoppedListening.resolve();
					};
				});
				const abort = agent.abort.bind(agent);
				vi.spyOn(agent, "abort").mockImplementation(reason => {
					void stoppedListening.promise.then(() => abort(reason));
				});
			}
			const opened = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
			session = opened;
			return { session: opened, mock };
		};
		/** A reply that streams until something aborts it; `streaming` settles once it has begun. */
		const streamingReply = () => {
			const started = Promise.withResolvers<void>();
			const reply = (): MockResponse => {
				started.resolve();
				return { delayMs: 60_000, content: ["never sent"] };
			};
			return { reply, streaming: started.promise };
		};
		/** Whether `omp --restore <sessionFile>` goes on with its turn, and the reply then ends it. */
		const restores = async (sessionFile: string): Promise<boolean> => {
			const reopened = await SessionManager.open(sessionFile, dir);
			const { session: restored, mock } = open(reopened, [{ content: ["the story"] }]);
			const wentOn = await restored.restoreInterruptedTurn();
			await restored.waitForIdle();
			expect(mock.calls.length).toBe(wentOn ? 1 : 0);
			if (wentOn) {
				const last = restored.agent.state.messages.at(-1);
				expect(last?.role === "assistant" && last.content).toContainEqual({ type: "text", text: "the story" });
			}
			return wentOn;
		};
		/** A reply that streams signed thinking and the start of its text, then waits for an abort. */
		const partialReply: StreamFn = target => {
			const stream = new AssistantMessageEventStream();
			const partial: AssistantMessage = {
				role: "assistant",
				content: [],
				api: target.api,
				provider: target.provider,
				model: target.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			queueMicrotask(() => {
				stream.push({ type: "start", partial });
				partial.content.push({ type: "thinking", thinking: "A lighthouse.", thinkingSignature: "sig" });
				stream.push({ type: "thinking_start", contentIndex: 0, partial });
				stream.push({ type: "thinking_delta", contentIndex: 0, delta: "A lighthouse.", partial });
				stream.push({ type: "thinking_end", contentIndex: 0, content: "A lighthouse.", partial });
				partial.content.push({ type: "text", text: "Once upon" });
				stream.push({ type: "text_start", contentIndex: 1, partial });
				stream.push({ type: "text_delta", contentIndex: 1, delta: "Once upon", partial });
			});
			return stream;
		};
		/**
		 * Prompt a first reply and run the interactive teardown for `reason` once it has
		 * streamed some text, before any assistant entry exists; the path of its session file.
		 */
		const cutOffFirstReply = async (
			reason: postmortem.Reason | undefined,
			options?: { abortSettlesLate?: boolean },
		): Promise<string> => {
			const sessionManager = SessionManager.create(dir, dir);
			const { session: activeSession } = open(sessionManager, [], { ...options, streamFn: partialReply });
			const streamed = Promise.withResolvers<void>();
			const stopWatching = activeSession.subscribe(event => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
					streamed.resolve();
			});
			const prompted = activeSession.prompt("tell a long story");
			await streamed.promise;
			stopWatching();
			await createSessionTeardown({
				getDraftText: () => "",
				beginDispose: () => activeSession.beginDispose(),
				saveDraft: async () => {},
				disposeSession: reason => activeSession.dispose({ reason }),
			})(reason);
			await prompted.catch(() => {});
			session = undefined;
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a session file path");
			return sessionFile;
		};
		return { dir, open, streamingReply, restores, cutOffFirstReply };
	}

	// A GUI stop (SIGTERM) or a closed terminal signals omp while its first reply streams,
	// before any assistant entry exists. Quitting mid-reply disposes it with no signal, and
	// SIGINT is Ctrl+C where omp's terminal is not raw (`omp -p`): both are the user
	// stopping it. Only the first leaves a turn `omp --restore` goes on with, and the
	// listing says which.
	for (const reason of [postmortem.Reason.SIGTERM, postmortem.Reason.SIGINT, undefined]) {
		const restorable = reason === postmortem.Reason.SIGTERM;
		it(`${restorable ? "keeps" : "leaves"} a reply cut off by ${reason ?? "quitting"} ${restorable ? "restorable" : "as the user stopped it"}`, async () => {
			const store = await openStore("@pi-session-exit-mid-reply-");
			const sessionFile = await store.cutOffFirstReply(reason);
			expect(await readSessionInfo(sessionFile)).toMatchObject({
				status: restorable ? "interrupted" : "aborted",
				restorable,
			});
			expect(await store.restores(sessionFile)).toBe(restorable);
		});
	}

	// When its terminal goes away (a closed PTY, a killed GUI server), or the user quits
	// mid-reply, omp's teardown can unsubscribe from the agent before the agent has ended
	// the reply it was asked to abort. That reply still has to reach the session file, as
	// the record a teardown that kept listening writes: completed, its committed head ahead
	// of it. On a first turn nothing else would ever create the file, so the prompt would be
	// lost with it and there would be nothing to restore.
	for (const reason of [postmortem.Reason.SIGHUP, undefined]) {
		const restorable = reason === postmortem.Reason.SIGHUP;
		it(`saves a first reply cut off by ${reason ?? "quitting"} the same when the agent ends it after the teardown stopped listening`, async () => {
			const store = await openStore("@pi-session-exit-late-abort-");
			/** The session file's messages and custom entries, as the fields restore and listing read. */
			const records = async (sessionFile: string) =>
				(await Bun.file(sessionFile).text())
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line))
					.flatMap(entry => {
						if (entry.type === "custom") return [entry.customType];
						if (entry.type !== "message") return [];
						const { role, stopReason, errorMessage, content, completedAt } = entry.message;
						return role === "assistant"
							? [
									{
										role,
										stopReason,
										errorMessage,
										content: content.map((block: { type: string }) => block.type),
										completed: typeof completedAt === "number",
									},
								]
							: [role];
					});
			const sessionFiles: string[] = [];
			for (const abortSettlesLate of [false, true]) {
				const sessionFile = await store.cutOffFirstReply(reason, { abortSettlesLate });
				expect(await readSessionInfo(sessionFile)).toMatchObject({
					status: restorable ? "interrupted" : "aborted",
					restorable,
				});
				sessionFiles.push(sessionFile);
			}
			const [heard, late] = await Promise.all(sessionFiles.map(records));
			expect(heard).toEqual([
				// The head the first request committed to (upstream replaced the prompt digest with it).
				"committed-head",
				"user",
				// Recorded as the teardown began, under the prompt: no reply existed yet.
				"session_exit",
				{
					role: "assistant",
					stopReason: "aborted",
					errorMessage: restorable ? INTERRUPTED_TURN_ERROR : "Request was aborted",
					content: ["thinking", "text"],
					completed: true,
				},
			]);
			expect(late).toEqual(heard);
			expect(await store.restores(sessionFiles[1])).toBe(restorable);
			// The teardown listens through its 5 s drain before it stops; the late abort lands after that.
		}, 20_000);
	}

	// A parent's signal teardown aborts each subagent's turn through `abort()` with no
	// reason, after the signal recorded the subagent's own exit; a turn the user stopped
	// before the signal stays stopped.
	for (const order of ["the signal, then the abort", "the abort, then the signal"] as const) {
		const restorable = order === "the signal, then the abort";
		it(`${restorable ? "keeps" : "leaves"} a subagent reply ended by ${order} ${restorable ? "restorable" : "as stopped"}`, async () => {
			const store = await openStore("@pi-session-exit-subagent-");
			const recorders: ((reason: postmortem.Reason) => void | Promise<void>)[] = [];
			const register = postmortem.register;
			vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
				if (!id.startsWith("agent-session:")) return register(id, callback, options);
				recorders.push(callback);
				return () => {};
			});
			const sessionManager = SessionManager.create(store.dir, store.dir);
			sessionManager.appendMessage({ role: "user", content: "say hi", timestamp: Date.now() });
			sessionManager.appendMessage({
				...pendingAssistant,
				content: [{ type: "text", text: "hi" }],
				stopReason: "stop",
			});
			const { reply, streaming } = store.streamingReply();
			const { session: subagent } = store.open(sessionManager, [reply]);
			const prompted = subagent.prompt("now tell a long story");
			await streaming;
			// The prompt persists from its own event handler, long before a real signal
			// lands mid-reply; `abort()` would drop it while still queued.
			const persisted = () =>
				sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "user")
					.length === 2;
			while (!persisted()) await Bun.sleep(1);
			const signal = async () => {
				for (const recorder of recorders) await recorder(postmortem.Reason.SIGTERM);
			};
			if (restorable) await signal();
			await subagent.abort();
			if (!restorable) await signal();
			await prompted.catch(() => {});
			await subagent.dispose();
			session = undefined;

			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session file");
			expect(await readSessionInfo(sessionFile)).toMatchObject({
				status: restorable ? "interrupted" : "aborted",
				restorable,
			});
			expect(await store.restores(sessionFile)).toBe(restorable);
		});
	}

	// The GUI's End session sends SIGINT and kills omp if it has not stopped within a grace period;
	// a crash or power loss can cut a teardown short too. The signal is recorded as it lands, so a
	// first prompt in a session already on disk (after /new, or resumed before any reply) reads as
	// the user's stop then, not as a prompt left for `omp --restore` to send again.
	for (const reason of [postmortem.Reason.SIGINT, postmortem.Reason.SIGTERM]) {
		const restorable = reason === postmortem.Reason.SIGTERM;
		it(`records ${reason} under a first prompt, so the file reads ${restorable ? "restorable" : "as stopped"} if omp dies right after`, async () => {
			const store = await openStore("@pi-session-exit-first-prompt-");
			const recorders: ((reason: postmortem.Reason) => void | Promise<void>)[] = [];
			const register = postmortem.register;
			vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
				if (!id.startsWith("agent-session:")) return register(id, callback, options);
				recorders.push(callback);
				return () => {};
			});
			const sessionManager = SessionManager.create(store.dir, store.dir);
			await sessionManager.newSession();
			const { reply, streaming } = store.streamingReply();
			const { session: activeSession } = store.open(sessionManager, [reply]);
			const prompted = activeSession.prompt("tell a long story");
			await streaming;
			const prompt = () =>
				sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.role === "user");
			while (!prompt()) await Bun.sleep(1);
			// The signal lands, and omp is killed before its teardown gets any further.
			for (const recorder of recorders) await recorder(reason);

			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a session file path");
			expect(await readSessionInfo(sessionFile)).toMatchObject({ status: "pending", restorable });
			await activeSession.abort();
			await prompted.catch(() => {});
		});
	}

	// Resuming a session whose turn a signal ended before its teardown could close it closes it as
	// that teardown would have: a SIGINT is the user's stop, which `omp --restore` leaves alone, and
	// a SIGTERM cut it off, so restore goes on with it. Either way the call left running gets a result.
	for (const reason of [postmortem.Reason.SIGINT, postmortem.Reason.SIGTERM]) {
		const restorable = reason === postmortem.Reason.SIGTERM;
		it(`closes a tool call ${reason} left running as ${restorable ? "cut off" : "stopped by the user"} on resume`, () => {
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage({ role: "user", content: "inspect the file", timestamp: Date.now() });
			sessionManager.appendMessage(pendingAssistant);
			sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
				reason,
				kind: "signal",
				recordedAt: "2026-07-11T02:20:08.800Z",
				pendingToolCalls: [{ toolCallId: "toolu_repro", toolName: "bash" }],
			});

			const branch = sessionManager.getBranch();
			const closing = createInterruptedTurnAbortMessage(branch);
			expect(closing).toMatchObject({
				role: "assistant",
				stopReason: "aborted",
				errorMessage: restorable ? INTERRUPTED_TURN_ERROR : USER_INTERRUPT_LABEL,
			});
			for (const result of createInterruptedToolResults(branch)) sessionManager.appendMessage(result);
			sessionManager.appendMessage(closing!);
			expect(collectPendingToolCalls(sessionManager.getBranch())).toEqual([]);
			expect(createInterruptedTurnAbortMessage(sessionManager.getBranch())).toBeUndefined();
			expect(hasRestorableTurn(sessionManager.getBranch())).toBe(restorable);
		});
	}

	// `interrupted` and `pending` also cover turns `omp --restore` has nothing to go on
	// with; `restorable` tells them apart, as the listing reads them from disk.
	it("lists whether omp --restore goes on with a session, past its status", async () => {
		tempDir = TempDir.createSync("@pi-session-exit-listing-");
		const call = { type: "toolCall" as const, id: "toolu_cut", name: "bash", arguments: { command: "ls" } };
		const prompt = { role: "user" as const, content: "list the files", timestamp: Date.now() };
		const signalExit = { reason: "sigterm", kind: "signal", recordedAt: "2026-07-11T02:20:08.800Z" };
		const normalExit = { reason: "dispose", kind: "normal", recordedAt: "2026-07-11T02:20:08.800Z" };
		// What a signal mid-tool records, before its teardown aborts the tool and the reply.
		const pendingToolCalls = [{ toolCallId: call.id, toolName: call.name }];
		const sigintExit = { ...signalExit, reason: "sigint" };
		const sigintMidTool = { ...sigintExit, pendingToolCalls };
		const sigtermMidTool = { ...signalExit, pendingToolCalls };
		const toolUse = { ...pendingAssistant, content: [call], stopReason: "toolUse" as const };
		const abortedResult: Message = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "Command aborted" }],
			isError: true,
			timestamp: Date.now(),
		};
		const answered = {
			...pendingAssistant,
			content: [{ type: "text" as const, text: "done" }],
			stopReason: "stop" as const,
		};
		const cases: {
			name: string;
			entries: (["message", Message] | ["exit", object])[];
			status: string;
			restorable: boolean;
		}[] = [
			{
				// The user pressed Esc after the reply's tool calls streamed.
				name: "stopped by the user",
				entries: [
					["message", prompt],
					[
						"message",
						{ ...pendingAssistant, content: [call], stopReason: "aborted", errorMessage: "Interrupted by user" },
					],
					["message", createSyntheticToolResultMessage(call, "aborted", "Interrupted by user")],
				],
				status: "interrupted",
				restorable: false,
			},
			{
				// A signal cut the reply off after its tool calls streamed.
				name: "cut off by a signal",
				entries: [
					["message", prompt],
					["exit", signalExit],
					[
						"message",
						{ ...pendingAssistant, content: [call], stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR },
					],
					["message", createSyntheticToolResultMessage(call, "aborted", INTERRUPTED_TURN_ERROR)],
				],
				status: "interrupted",
				restorable: true,
			},
			{
				// The session was reopened and ended (SIGINT) with nothing running: like
				// quitting it, the user left the turn as it was.
				name: "cut off by a signal, then reopened and ended",
				entries: [
					["message", prompt],
					["exit", signalExit],
					[
						"message",
						{ ...pendingAssistant, content: [call], stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR },
					],
					["message", createSyntheticToolResultMessage(call, "aborted", INTERRUPTED_TURN_ERROR)],
					["exit", sigintExit],
				],
				status: "interrupted",
				restorable: false,
			},
			{
				// A server stop of the reopened session is not the user's choice.
				name: "cut off by a signal, then reopened and cut off again",
				entries: [
					["message", prompt],
					["exit", signalExit],
					[
						"message",
						{ ...pendingAssistant, content: [call], stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR },
					],
					["message", createSyntheticToolResultMessage(call, "aborted", INTERRUPTED_TURN_ERROR)],
					["exit", signalExit],
				],
				status: "interrupted",
				restorable: true,
			},
			{
				// End session (SIGINT) mid-tool, and omp was killed before its teardown wrote
				// anything more: restore would run the command the user stopped again.
				name: "stopped by SIGINT, then killed",
				entries: [
					["message", prompt],
					["message", toolUse],
					["exit", sigintMidTool],
				],
				status: "interrupted",
				restorable: false,
			},
			{
				name: "cut off by SIGTERM, then killed",
				entries: [
					["message", prompt],
					["message", toolUse],
					["exit", sigtermMidTool],
				],
				status: "interrupted",
				restorable: true,
			},
			{
				// The teardown saved the aborted tool's result, not yet the reply it aborted.
				name: "stopped by SIGINT, then killed during its teardown",
				entries: [
					["message", prompt],
					["message", toolUse],
					["exit", sigintMidTool],
					["message", abortedResult],
				],
				status: "interrupted",
				restorable: false,
			},
			{
				name: "stopped at the output limit",
				entries: [
					["message", prompt],
					["message", { ...answered, stopReason: "length" }],
				],
				status: "interrupted",
				restorable: false,
			},
			{
				name: "prompted, then quit",
				entries: [
					["message", prompt],
					["message", answered],
					["message", { ...prompt, content: "and the hidden ones" }],
					["exit", normalExit],
				],
				status: "pending",
				restorable: false,
			},
			{
				name: "prompted, then killed",
				entries: [
					["message", prompt],
					["message", answered],
					["message", { ...prompt, content: "and the hidden ones" }],
				],
				status: "pending",
				restorable: true,
			},
		];
		for (const [index, { name, entries, status, restorable }] of cases.entries()) {
			const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), String(index)));
			for (const [kind, value] of entries) {
				if (kind === "message") sessionManager.appendMessage(value);
				else sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, value);
			}
			await sessionManager.close();
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session file");
			expect({ name, info: await readSessionInfo(sessionFile) }).toMatchObject({
				name,
				info: { status, restorable },
			});
		}
	});

	it("keeps the signal reason through an SDK session's dispose", async () => {
		tempDir = TempDir.createSync("@pi-session-exit-sdk-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		sessionManager.appendMessage({ role: "user", content: "say hi", timestamp: Date.now() });
		sessionManager.appendMessage({
			...pendingAssistant,
			content: [{ type: "text", text: "hi" }],
			stopReason: "stop",
		});
		const created = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});

		// The interactive teardown disposes the session the SDK built; the reason it
		// passes decides whether a turn in flight ends restorable.
		await created.session.dispose({ reason: postmortem.Reason.SIGTERM });

		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const reopened = await SessionManager.open(sessionFile, tempDir.path());
		const exitEntry = reopened
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE);
		await reopened.close();
		if (exitEntry?.type !== "custom") throw new Error("Expected session exit marker");
		expect(exitEntry.data).toMatchObject({ reason: "sigterm", kind: "signal" });
	});

	it("does not materialize an empty session just to write an exit marker", async () => {
		const { dir, modelRegistry } = await setup("pi-empty-session-exit-");
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persistent session file path");
		createSession(sessionManager, modelRegistry);

		await session!.dispose();
		session = undefined;

		expect(fs.existsSync(sessionFile)).toBe(false);
		expect(
			sessionManager
				.getEntries()
				.some(entry => entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE),
		).toBe(false);
	});

	it("does not fork a session another live process owns when this process only loaded it", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const { dir, modelRegistry } = await setup("pi-unowned-session-exit-");
		const creator = SessionManager.create(dir.path(), dir.path());
		creator.appendMessage({ role: "user", content: "inspect the file", timestamp: Date.now() });
		creator.appendMessage({ ...pendingAssistant, content: [{ type: "text", text: "done" }], stopReason: "stop" });
		await creator.flush();
		const sessionFile = creator.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await creator.close();

		// Another live omp process writes the session, so it holds the ownership lease.
		const ownerScript = dir.join("owner.ts");
		await Bun.write(
			ownerScript,
			[
				`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
				"const manager = await SessionManager.open(process.argv[2], undefined, undefined, { suppressBreadcrumb: true });",
				'manager.appendMessage({ role: "user", content: "owner turn", timestamp: Date.now() });',
				"await manager.flush();",
				'process.stdout.write("ready\\n");',
				"for await (const _ of console) {}",
				"await manager.close();",
			].join("\n"),
		);
		// The live `process.env`, so the owner meets this process's session-owner leases.
		const owner = Bun.spawn([process.execPath, ownerScript, sessionFile], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		try {
			const { value } = await owner.stdout.getReader().read();
			expect(new TextDecoder().decode(value)).toBe("ready\n");

			// This process only loads the session to read its history, then exits.
			const sessionManager = await SessionManager.open(sessionFile, dir.path(), undefined, {
				suppressBreadcrumb: true,
			});
			createSession(sessionManager, modelRegistry);
			await session!.dispose();
			session = undefined;

			expect(sessionManager.getSessionFile()).toBe(sessionFile);
			expect(fs.readdirSync(dir.path()).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(sessionFile),
			]);
		} finally {
			owner.stdin.end();
			await owner.exited;
		}
	}, 30_000);

	it("tracks assistant tool calls as pending regardless of stopReason until the result is recorded", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ ...pendingAssistant, stopReason: "stop" });
		expect(collectPendingToolCalls(sm.getBranch())).toMatchObject([PENDING]);
		expect(describePendingToolCalls(sm.getBranch())).toContain("bun run check:ts");

		sm.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, { ...PENDING, startedAt: new Date().toISOString() });
		sm.appendMessage(toolResult("toolu_repro", "bash", "ok"));
		expect(collectPendingToolCalls(sm.getBranch())).toEqual([]);
		expect(describePendingToolCalls(sm.getBranch())).toBeUndefined();
	});

	it("does not restore pending tool calls, exits, or background bash jobs from before /clear", async () => {
		const sm = turn();
		sm.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, PENDING);
		sm.appendMessage({
			...toolResult("toolu_bg", "bash", "started"),
			details: { async: { type: "bash", jobId: "bg-clear", state: "running" } },
		});
		appendExit(sm);
		sm.appendResetBoundary();
		expect(sessionExitFollowsLastMessage(sm.getBranch())).toBe(false);
		appendExit(sm);

		const cleared = sm.getBranch();
		expect(hasRestorableTurn(cleared)).toBe(false);
		expect(describePendingToolCalls(cleared)).toBeUndefined();
		expect(createInterruptedToolResults(cleared, "fork")).toEqual([]);
		expect(createInterruptedTurnAbortMessage(cleared)).toBeUndefined();

		const manager = new AsyncJobManager({});
		try {
			restoreTerminatedBashJobs(cleared, manager, "main");
			expect(manager.getJob("bg-clear")).toBeUndefined();
		} finally {
			await manager.dispose();
		}

		sm.appendMessage({ role: "user", content: "new request", timestamp: Date.now() });
		expect(hasRestorableTurn(sm.getBranch())).toBe(true);
	});

	it("ignores a message-form eval snapshot alone after /clear, while restoring a post-clear custom prompt", () => {
		const sm = turn({
			...pendingAssistant,
			content: [{ type: "text", text: "done" }],
			stopReason: "stop",
		});
		const evalSnapshot = () => ({
			role: "custom" as const,
			customType: EVAL_STATE_CONTEXT_TYPE,
			content: "eval snapshot",
			display: false,
			timestamp: Date.now(),
		});
		const resetId = sm.appendResetBoundary();
		sm.appendMessage(evalSnapshot());
		appendExit(sm, "signal");

		const cleared = sm.getBranch();
		const { api, provider, model } = pendingAssistant;
		expect(hasRestorableTurn(cleared)).toBe(false);
		expect(createInterruptedTurnAbortMessage(cleared, { api, provider, model })).toBeUndefined();

		sm.branch(resetId);
		sm.appendCustomMessageEntry("extension-trigger", "resume after clear", false);
		sm.appendMessage(evalSnapshot());
		appendExit(sm, "signal");
		expect(hasRestorableTurn(sm.getBranch())).toBe(true);
	});

	it("reconstructs an abnormal process-exit tail as one terminal aborted assistant message", () => {
		const sm = turn();
		sm.appendMessage(toolResult("toolu_repro", "bash", "partial result stays in history"));
		appendExit(sm);

		const recovered = createInterruptedTurnAbortMessage(sm.getBranch());
		expect(recovered).toMatchObject({
			role: "assistant",
			content: [],
			api: pendingAssistant.api,
			provider: pendingAssistant.provider,
			model: pendingAssistant.model,
			stopReason: "aborted",
		});
		expect(recovered?.errorMessage).toContain("process exited");

		sm.appendMessage(recovered!);
		expect(createInterruptedTurnAbortMessage(sm.getBranch())).toBeUndefined();
		expect(
			sm
				.buildSessionContext()
				.messages.some(
					message =>
						message.role === "toolResult" &&
						message.content.some(part => part.type === "text" && part.text === "partial result stays in history"),
				),
		).toBe(true);
	});

	it("closes a turn cut off without an exit record only when --restore assumes the exit, until a normal exit follows", () => {
		const sm = turn();
		// SIGKILL or power loss: no session_exit was written.
		const crashed = sm.getBranch();
		expect(createInterruptedTurnAbortMessage(crashed)).toBeUndefined();
		expect(hasRestorableTurn(crashed)).toBe(true);

		const closed = createInterruptedTurnAbortMessage(crashed, undefined, { assumeExit: true });
		expect(closed).toMatchObject({ role: "assistant", stopReason: "aborted", model: pendingAssistant.model });
		for (const result of createInterruptedToolResults(crashed)) sm.appendMessage(result);
		sm.appendMessage(closed!);
		expect(createInterruptedTurnAbortMessage(sm.getBranch(), undefined, { assumeExit: true })).toBeUndefined();
		// Closed but never retried: a later restore still goes on with it…
		expect(hasRestorableTurn(sm.getBranch())).toBe(true);
		// …unless the user quit normally after seeing it interrupted.
		appendExit(sm, "normal");
		expect(hasRestorableTurn(sm.getBranch())).toBe(false);
	});

	it.each([
		["a process exit with stopReason toolUse", turn(), "process_exit", {}],
		["a process exit with stopReason stop", turn({ ...pendingAssistant, stopReason: "stop" }), "process_exit", {}],
		["a normal exit reporting pending tool calls", turn(), "normal", { pendingToolCalls: [PENDING] }],
	])("reconstructs an interrupted tool-call tail after %s", (_label, sm, kind, extra) => {
		appendExit(sm, kind, extra);
		expect(createInterruptedTurnAbortMessage(sm.getBranch())).toMatchObject({
			role: "assistant",
			stopReason: "aborted",
		});
	});

	it("treats a command the user ran as no turn: after an answer it leaves nothing to restore, mid-turn the turn goes on", () => {
		const userCommand = {
			role: "bashExecution" as const,
			command: "omp update",
			output: "updated",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		};
		// `!omp update` after a finished answer, then `/restart` (a process exit): nothing to rerun.
		const answered = turn({ ...pendingAssistant, content: [{ type: "text", text: "done" }], stopReason: "stop" });
		answered.appendMessage(userCommand);
		appendExit(answered);
		expect(createInterruptedTurnAbortMessage(answered.getBranch())).toBeUndefined();
		expect(hasRestorableTurn(answered.getBranch())).toBe(false);

		// Run while a tool call was still unanswered: that turn is still the one cut off.
		const midTurn = turn();
		midTurn.appendMessage(userCommand);
		appendExit(midTurn);
		expect(createInterruptedTurnAbortMessage(midTurn.getBranch())).toMatchObject({ stopReason: "aborted" });
		expect(hasRestorableTurn(midTurn.getBranch())).toBe(true);
	});

	it("reconstructs a first user-message tail with selected model metadata", () => {
		const sm = turn(null);
		appendExit(sm);
		const { api, provider, model } = pendingAssistant;
		expect(createInterruptedTurnAbortMessage(sm.getBranch(), { api, provider, model })).toMatchObject({
			role: "assistant",
			api,
			provider,
			model,
			stopReason: "aborted",
		});
	});

	it("keeps an interrupted ask question in resumed model context without replaying completed calls", () => {
		const question = {
			html: '<form><p>Deploy now?</p><label><input type="radio" name="deploy" value="yes" checked> Yes</label></form>',
		};
		const sm = turn({
			...pendingAssistant,
			content: [
				{ type: "toolCall", id: "toolu_done", name: "read", arguments: { path: "deploy.md" } },
				{ type: "toolCall", id: "toolu_ask", name: "ask", arguments: question },
			],
		});
		sm.appendMessage(toolResult("toolu_done", "read", "Deployment instructions"));
		sm.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId: "toolu_ask",
			toolName: "ask",
			startedAt: "2026-09-30T00:00:00.000Z",
		});
		appendExit(sm);

		const branch = sm.getBranch();
		const aborted = createInterruptedTurnAbortMessage(branch);
		for (const result of createInterruptedToolResults(branch)) sm.appendMessage(result);
		sm.appendMessage(aborted!);
		const context = sm.buildSessionContext().messages;
		expect(context).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				content: expect.arrayContaining([
					expect.objectContaining({ type: "toolCall", id: "toolu_ask", arguments: question }),
				]),
			}),
		);
		expect(context.filter(message => message.role === "toolResult" && message.toolCallId === "toolu_ask")).toEqual([
			expect.objectContaining({
				isError: true,
				content: [expect.objectContaining({ text: expect.stringContaining("outcome is unknown") })],
			}),
		]);
		expect(
			context.filter(message => message.role === "toolResult" && message.toolCallId === "toolu_done"),
		).toHaveLength(1);
		expect(createInterruptedTurnAbortMessage(sm.getBranch())).toBeUndefined();
	});

	it("does not reconstruct clean, completed, superseded, already-closed, or malformed exits", () => {
		const normalExit = turn();
		appendExit(normalExit, "normal", { reason: "dispose" });

		const malformedPending = turn();
		appendExit(malformedPending, "normal", { pendingToolCalls: "not an array" });

		const completedTurn = turn({
			...pendingAssistant,
			content: [{ type: "text", text: "done" }],
			stopReason: "stop",
		});
		appendExit(completedTurn);

		const closedBySyntheticResults = turn({ ...pendingAssistant, stopReason: "error" });
		closedBySyntheticResults.appendMessage(
			toolResult("toolu_repro", "bash", "Tool execution stopped after model failure.", true),
		);
		appendExit(closedBySyntheticResults);

		const supersededExit = turn();
		appendExit(supersededExit);
		supersededExit.appendMessage({ role: "user", content: "new turn", timestamp: Date.now() });

		for (const sm of [normalExit, malformedPending, completedTurn, closedBySyntheticResults, supersededExit]) {
			expect(createInterruptedTurnAbortMessage(sm.getBranch())).toBeUndefined();
		}
	});
});
