import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcResponse } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { attachJsonlLineReader } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/jsonl.js";
import { CURSOR_STALE_BUILD_WARNING } from "../src/cursor-stale-build-warning.js";
import { isolatedPiEnv, piCli } from "./helpers/project-trust-contract-fixture.js";

type RpcOutput = RpcResponse | RpcExtensionUIRequest | JsonAgentSessionEvent;
type NotifyRequest = Extract<RpcExtensionUIRequest, { method: "notify" }>;

const RELOAD_COMMAND = "stale-build-reload";
const directoryLinkType = process.platform === "win32" ? "junction" : "dir";

function compileExtension(outDir: string): void {
	const result = spawnSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", outDir], {
		encoding: "utf8",
		timeout: 120_000,
	});
	expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

function createBuiltPackage(root: string): string {
	const packageDir = join(root, "package");
	mkdirSync(packageDir);
	copyFileSync(resolve("package.json"), join(packageDir, "package.json"));
	symlinkSync(resolve("node_modules"), join(packageDir, "node_modules"), directoryLinkType);
	symlinkSync(resolve("shared"), join(packageDir, "shared"), directoryLinkType);
	compileExtension(join(packageDir, "dist"));
	return packageDir;
}

function republishBuild(packageDir: string): void {
	const staged = join(packageDir, "dist.next");
	compileExtension(staged);
	rmSync(join(packageDir, "dist"), { recursive: true, force: true });
	renameSync(staged, join(packageDir, "dist"));
}

function writeReloadCommandExtension(root: string): string {
	const path = join(root, "reload-command.mjs");
	writeFileSync(path, `export default function (pi) {
	pi.registerCommand(${JSON.stringify(RELOAD_COMMAND)}, { description: "Reload", handler: async (_args, ctx) => { await ctx.reload(); } });
}
`);
	return path;
}

async function withReloadablePi(run: (session: { packageDir: string; reload: () => Promise<NotifyRequest[]> }) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "cursor-stale-build-"));
	mkdirSync(join(root, "home"));
	mkdirSync(join(root, "project"));
	const packageDir = createBuiltPackage(root);
	const child = spawn(process.execPath, [
		piCli, "--mode", "rpc", "--no-session", "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates",
		"--no-themes", "--no-context-files", "--offline", "-e", packageDir, "-e", writeReloadCommandExtension(root),
	], { cwd: join(root, "project"), env: isolatedPiEnv(join(root, "home"), join(root, "agent")) });
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	const lines: RpcOutput[] = [];
	const stopReading = attachJsonlLineReader(child.stdout, (line) => { lines.push(JSON.parse(line) as RpcOutput); });
	const request = async (command: RpcCommand & { id: string }) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		return vi.waitFor(() => {
			const response = lines.find((line): line is RpcResponse => line.type === "response" && line.id === command.id);
			if (!response) throw new Error(`Pi did not answer ${command.id}\n${stderr}`);
			return response;
		}, { timeout: 30_000, interval: 10 });
	};
	const staleWarnings = () => lines.filter((line): line is NotifyRequest =>
		line.type === "extension_ui_request" && line.method === "notify" && line.message === CURSOR_STALE_BUILD_WARNING);
	let reloads = 0;
	const reload = async () => {
		reloads += 1;
		const before = staleWarnings().length;
		expect(await request({ id: `reload-${reloads}`, type: "prompt", message: `/${RELOAD_COMMAND}` })).toMatchObject({ success: true });
		await request({ id: `settled-${reloads}`, type: "get_state" });
		return staleWarnings().slice(before);
	};
	try {
		await request({ id: "ready", type: "get_state" });
		await run({ packageDir, reload });
	} finally {
		stopReading();
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null) {
			const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
			await once(child, "exit");
			clearTimeout(kill);
		}
		rmSync(root, { recursive: true, force: true });
	}
}

it("does not warn when /reload finds the loaded build unchanged on disk", async () => {
	await withReloadablePi(async ({ reload }) => {
		expect(await reload()).toEqual([]);
	});
}, 120_000);

it("warns on /reload when the loaded build was replaced on disk, because pi keeps running the old modules", async () => {
	await withReloadablePi(async ({ packageDir, reload }) => {
		republishBuild(packageDir);
		expect(await reload()).toEqual([expect.objectContaining({ notifyType: "warning" })]);
	});
}, 120_000);
