import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { FORK_REPO, forkAssetName } from "../../src/cli/fork-release";
import { fixedNpmRegistry } from "../../src/cli/npm-registry";
import { getLatestRelease, runUpdateCommand } from "../../src/cli/update-cli";
import { AgentStorage } from "../../src/session/agent-storage";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const npmjs = fixedNpmRegistry();
const NOT_FOUND = () => new Response(null, { status: 404, statusText: "Not Found" });

interface RecordedRequest {
	url: string;
	authorization: string | null;
	signal?: AbortSignal | null;
}

/** Routes global fetch through `respond`, recording each request. */
function stubFetch(respond: (url: string) => Response | Promise<Response>): RecordedRequest[] {
	const requests: RecordedRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = String(input);
			requests.push({ url, authorization: new Headers(init?.headers).get("authorization"), signal: init?.signal });
			return respond(url);
		}),
	);
	return requests;
}

const urlsOf = (requests: RecordedRequest[]) => requests.map(request => request.url);

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runUpdateCommand version source", () => {
	const dirs: string[] = [];
	let settingsState: SettingsTestState | undefined;

	// `runUpdateCommand` initializes the Settings singleton from project/agent dirs; keep the host config out.
	beforeEach(async () => {
		settingsState = beginSettingsTest();
		const scratch = await makeDir("omp-update-settings-");
		setProjectDir(scratch);
		setAgentDir(path.join(scratch, "agent"));
	});

	afterEach(async () => {
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		await Promise.all(dirs.splice(0).map(dir => removeWithRetries(dir)));
	});

	async function makeDir(prefix: string): Promise<string> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
		dirs.push(dir);
		return dir;
	}

	/** PATH holds only what the test puts there, so no host brew/mise/bun/npm/omp joins target resolution. */
	async function isolatePath(): Promise<string> {
		const dir = await makeDir("omp-update-path-");
		process.env.PATH = dir;
		process.env.PI_BUILD_URL = "https://build.test";
		return dir;
	}

	function quiet(): { logs: string[] } {
		const logs: string[] = [];
		const record = (...args: unknown[]) => {
			logs.push(args.join(" "));
		};
		vi.spyOn(console, "log").mockImplementation(record);
		vi.spyOn(console, "error").mockImplementation(record);
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`process.exit(${code}): ${logs.join("\n")}`);
		}) as typeof process.exit);
		return { logs };
	}

	const asset = forkAssetName();
	const tag = "fork-v999.0.0-aaaaaaaaaa";
	const releasesUrl = `https://api.github.com/repos/${FORK_REPO}/releases?per_page=20`;
	const download = `https://github.com/${FORK_REPO}/releases/download/${tag}`;

	/** The fork's release list and digest, plus the binary `next`, served the way GitHub serves them. */
	function forkRelease(next: string): (url: string) => Response {
		return url => {
			if (url === releasesUrl) {
				return Response.json([
					{
						tag_name: tag,
						target_commitish: "a".repeat(40),
						draft: false,
						prerelease: false,
						published_at: "2026-11-01T07:00:00Z",
						assets: [asset, `${asset}.sha256`].map(name => ({
							name,
							size: Buffer.byteLength(next),
							browser_download_url: `${download}/${name}`,
						})),
					},
				]);
			}
			if (url === `${download}/${asset}.sha256`) return new Response(`${Bun.SHA256.hash(next, "hex")}  ${asset}\n`);
			if (url === `${download}/${asset}`) return new Response(next);
			return new Response(null, { status: 404 });
		};
	}

	it.skipIf(!asset)("checks only the fork's releases, with a timeout", async () => {
		await isolatePath();
		const { logs } = quiet();
		const requests = stubFetch(forkRelease("#!/bin/sh\necho omp/999.0.0\n"));

		await runUpdateCommand({ force: false, check: true });

		expect(requests.map(request => request.url)).toEqual([releasesUrl, `${download}/${asset}.sha256`]);
		for (const request of requests) expect(request.signal).toBeInstanceOf(AbortSignal);
		expect(logs.some(line => line.includes("New version available: 999.0.0 (aaaaaaaaaa)"))).toBe(true);
	});

	it.skipIf(!asset || process.platform === "win32")(
		"replaces the standalone binary on PATH with the fork's release",
		async () => {
			const dir = await isolatePath();
			const ompPath = path.join(dir, "omp");
			await Bun.write(ompPath, "#!/bin/sh\necho omp/1.0.0\n");
			await fs.chmod(ompPath, 0o755);
			const next = "#!/bin/sh\necho omp/999.0.0\n";
			const { logs } = quiet();
			const requests = stubFetch(forkRelease(next));

			await runUpdateCommand({ force: false, check: false });

			expect(requests.map(request => request.url)).toEqual([
				releasesUrl,
				`${download}/${asset}.sha256`,
				`${download}/${asset}`,
			]);
			expect(await Bun.file(ompPath).text()).toBe(next);
			expect(logs.some(line => line.includes("Updated to 999.0.0"))).toBe(true);
		},
	);

	it("refuses the canary channel, which the fork does not publish", async () => {
		await isolatePath();
		const { logs } = quiet();
		const requests = stubFetch(() => new Response(null, { status: 404 }));

		await expect(runUpdateCommand({ force: false, check: true, channel: "canary" })).rejects.toThrow(
			"process.exit(1)",
		);
		expect(requests).toEqual([]);
		expect(logs.some(line => line.includes("publishes no canary builds"))).toBe(true);
	});
});

describe("getLatestRelease on the public registry", () => {
	/** Serves the manifest of the first package name the decoded URL contains. */
	function stubRegistry(manifests: Record<string, unknown>): RecordedRequest[] {
		return stubFetch(url => {
			const decoded = decodeURIComponent(url);
			for (const pkg in manifests) if (decoded.includes(pkg)) return Response.json(manifests[pkg]);
			return NOT_FOUND();
		});
	}

	it("follows omp.rename to the new package and resolves version, dist, and names from its manifest", async () => {
		const requests = stubRegistry({
			"@new/omp": { version: "999.1.0", omp: { dist: "npm" } },
			"@oh-my-pi/pi-coding-agent": {
				version: "999.0.0",
				omp: { dist: "binary", rename: { package: "@new/omp", natives: "@new/natives" } },
			},
		});

		const release = await getLatestRelease({ registries: npmjs });

		expect(release).toMatchObject({
			version: "999.1.0",
			dist: "npm",
			packages: { pkg: "@new/omp", natives: "@new/natives" },
		});
		expect(urlsOf(requests)).toEqual([
			"https://registry.npmjs.org/@oh-my-pi%2fpi-coding-agent/latest",
			"https://registry.npmjs.org/@new%2fomp/latest",
		]);
	});

	it("fetches the canary dist-tag when checking the canary channel", async () => {
		const requests = stubRegistry({ "@oh-my-pi/pi-coding-agent": { version: "999.0.0-canary.1" } });
		await getLatestRelease({ channel: "canary", registries: npmjs });
		expect(urlsOf(requests)).toEqual(["https://registry.npmjs.org/@oh-my-pi%2fpi-coding-agent/canary"]);
	});

	it("ignores a rename pointer that cycles back to an already-visited package", async () => {
		const requests = stubRegistry({
			"@oh-my-pi/pi-coding-agent": { version: "999.0.0", omp: { rename: { package: "@oh-my-pi/pi-coding-agent" } } },
		});

		const release = await getLatestRelease({ registries: npmjs });

		expect(requests).toHaveLength(1);
		expect(release).toMatchObject({
			version: "999.0.0",
			packages: { pkg: "@oh-my-pi/pi-coding-agent", natives: "@oh-my-pi/pi-natives" },
		});
	});

	it("translates Bun's UnsupportedProxyProtocol fetch failure into an actionable CLI message", async () => {
		stubFetch(() => {
			throw new Error(
				'UnsupportedProxyProtocol fetching "https://registry.npmjs.org/@oh-my-pi/pi-coding-agent/latest". ' +
					"For more information, pass `verbose: true` in the second argument to fetch()",
			);
		});

		const message = await getLatestRelease({ timeoutMs: 5000, registries: npmjs }).then(
			() => "",
			(e: unknown) => (e as Error).message,
		);

		// The raw fetch() instruction the CLI user cannot act on must not leak; supported schemes are named instead.
		expect(message).not.toContain("verbose: true");
		expect(message).not.toContain("fetch()");
		expect(message).toMatch(/SOCKS/i);
		expect(message).toMatch(/https?:\/\//i);
	});
});

describe("getLatestRelease configured registry", () => {
	const FEED = "https://npm.corp.example/api/npm/feed/";
	const SHORTCUT = `${FEED}@oh-my-pi%2fpi-coding-agent/latest`;
	const PACKUMENT = `${FEED}@oh-my-pi%2fpi-coding-agent`;
	const feed = () => ({ url: FEED, source: "/home/u/.npmrc", authorization: "Bearer s3cret" });
	const packument = (version: string) => ({
		"dist-tags": { latest: version },
		versions: { [version]: { version, omp: { dist: "binary" } } },
	});

	it("queries the configured feed with its credentials and reports it for the install pin", async () => {
		const requests = stubFetch(() => Response.json({ version: "999.0.0" }));

		const release = await getLatestRelease({ registries: feed });

		expect(requests).toMatchObject([{ url: SHORTCUT, authorization: "Bearer s3cret" }]);
		expect(release.registry).toBe(FEED);
	});

	it.each([
		["the feed does not serve the dist-tag shortcut", NOT_FOUND],
		// A curated tag's empty packument fields must not shadow the real packument.
		[
			"a tagged manifest has empty packument fields",
			() => Response.json({ version: "999.9.0", "dist-tags": {}, versions: {}, time: {} }),
		],
		["the shortcut returns 200 without a version", () => Response.json({ success: false, error: "not found" })],
		["the shortcut returns 200 with a non-JSON body", () => new Response("<html>Nexus</html>", { status: 200 })],
	])("falls back to the full packument when %s", async (_label, shortcut) => {
		const requests = stubFetch(url => (url.endsWith("/latest") ? shortcut() : Response.json(packument("999.2.0"))));

		const release = await getLatestRelease({ registries: feed });

		expect(urlsOf(requests)).toEqual([SHORTCUT, PACKUMENT]);
		expect(release).toMatchObject({ version: "999.2.0", dist: "binary" });
	});

	it("resolves the tagged version when the feed answers the dist-tag shortcut with the full packument", async () => {
		const requests = stubFetch(() => Response.json(packument("999.3.0")));

		const release = await getLatestRelease({ registries: feed });

		expect(urlsOf(requests)).toEqual([SHORTCUT]);
		expect(release).toMatchObject({ version: "999.3.0", dist: "binary" });
	});

	it("surfaces a body-read failure on the shortcut instead of retrying the packument", async () => {
		const requests = stubFetch(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new Error("connection reset mid-body"));
						},
					}),
					{ status: 200 },
				),
		);

		await expect(getLatestRelease({ registries: feed })).rejects.toThrow("connection reset mid-body");
		expect(requests).toHaveLength(1);
	});

	it("reports a missing canary dist-tag on the feed as no canary release", async () => {
		stubFetch(url => (url.endsWith("/canary") ? NOT_FOUND() : Response.json(packument("1.0.0"))));

		await expect(getLatestRelease({ channel: "canary", registries: feed })).rejects.toThrow(
			"No canary release has been published",
		);
	});
});
