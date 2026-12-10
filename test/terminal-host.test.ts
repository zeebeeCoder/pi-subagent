import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { killRun, launchRun, placementOf, renameRunWindow, runIsLive, type RunMetadata, writeMetadata } from "../shared.ts";
import { rexHost, UnconfirmedLaunch, placedTerminal } from "../terminal-host.ts";

const dir = () => mkdtempSync(join(tmpdir(), "pi-host-test-"));
test("legacy placements resolve without migration; invalid targets fail closed", () => {
	const runDir = dir();
	try {
		const run = { version: 1, handle: "abc123", runDir, tmuxSession: "pi-subagent-abc123" } as RunMetadata;
		assert.deepEqual(placementOf(run), { host: "tmux", session: run.tmuxSession });
		assert.throws(() => placementOf({ ...run, tmuxSession: "other" }));
		assert.equal(placementOf({ ...run, tmuxMode: "window" })?.host, "tmux");
		writeFileSync(join(runDir, "placement.json"), JSON.stringify({ host: "rex", session: "active", block: "focused" }));
		assert.throws(() => placementOf(run));
	} finally { rmSync(runDir, { recursive: true }); }
});

test("Rex query failure is unknown; ambiguous launch result never becomes a target", () => {
	const root = dir();
	const env = { ...process.env };
	try {
		const uuid = "00000000-0000-4000-8000-000000000001";
		const p = { host: "rex" as const, session: `session:${uuid}`, block: `block:${uuid}` };
		process.env.REX_SESSION = p.session;
		process.env.PATH = root;
		writeFileSync(join(root, "rex"), '#!/bin/sh\ncase "$2" in run) echo "{}";; *) exit 1;; esac\n', { mode: 0o700 });
		assert.equal(rexHost.inspect(p), "unknown");
		assert.throws(() => rexHost.close(p));
		assert.throws(() => rexHost.launch({ handle: "abc123", cwd: root, argv: ["pi"] }), UnconfirmedLaunch);
	} finally {
		process.env.PATH = env.PATH;
		if (env.REX_SESSION === undefined) delete process.env.REX_SESSION; else process.env.REX_SESSION = env.REX_SESSION;
		rmSync(root, { recursive: true });
	}
});

// Explicit opt-in: uses real terminals; never sends a prompt to a model.
for (const kind of ["tmux", "rex"]) test(`${kind}: spawn, relabel, close, relaunch with original transcript`, { skip: process.env.TEST_TERMINAL !== kind }, async () => {
	const runDir = dir();
	const sessionFile = join(runDir, "session.jsonl");
	const handle = randomBytes(3).toString("hex");
	const run = { version: 2, handle, runDir, sessionFile, cwd: runDir, provider: "test", model: "test", thinking: "off", state: "starting" } as RunMetadata;
	const env = { ...process.env };
	const rexState = () => JSON.parse(execFileSync("rex", ["session", "inspect", env.REX_SESSION!, "--json"], { encoding: "utf8" }));
	try {
		process.env.PI_SUBAGENT_PI_EXECUTABLE = join(runDir, "parent pi");
		writeFileSync(join(runDir, "pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
		process.env.PATH = runDir + ":" + env.PATH;
		if (kind === "tmux") {
			// Start a private server, unaffected by the developer's tmux server or configuration.
			delete process.env.TMUX; delete process.env.TMUX_PANE; delete process.env.REX_BLOCK;
			process.env.TMUX_TMPDIR = runDir;
			execFileSync("tmux", ["-f", "/dev/null", "new-session", "-d", "-s", "anchor"]);
		}
		writeFileSync(sessionFile, "transcript sentinel");
		writeMetadata(run);
		writeFileSync(join(runDir, "parent pi"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$PI_SUBAGENT_RUN_DIR/args"\nexec /bin/sleep 60\n', { mode: 0o700 });
		const active = kind === "rex" && rexState().active_window_id;
		let previous: ReturnType<typeof placedTerminal> | undefined;
		for (const first of [true, false]) {
			if (!first && kind === "tmux") {
				process.env.TMUX = execFileSync("tmux", ["display-message", "-p", "#{socket_path},0,0"], { encoding: "utf8" }).trim();
				process.env.TMUX_PANE = "%0";
			}
			launchRun(run, first ? ["first prompt"] : []);
			const placement = placementOf(run)!;
			assert.equal(placement.host, kind);
			const child = placedTerminal(placement);
			try {
				for (let i = 0; i < 50 && (!existsSync(join(runDir, "args")) || readFileSync(join(runDir, "args"), "utf8").split("--session").length < (first ? 2 : 3)); i++) await delay(50);
				previous?.close(); // stale receipt must never close the relaunched child
				assert.equal(child.inspect(), "present");
				assert.equal(runIsLive(run), true);
				renameRunWindow({ ...run, name: "renamed child" });
				if (placement.host === "rex") {
					assert.equal(rexState().active_window_id, active);
					await child.reveal({ stop() {}, start() {}, requestRender() {} });
					const state = rexState();
					assert.equal(state.windows.find((w: { window_id: string }) => w.window_id === state.active_window_id).focused_block_id, placement.block);
					execFileSync("rex", ["window", "focus", active]);
				}
			} finally { killRun(run); }
			assert.equal(child.inspect(), "gone");
			previous = child;
		}
		const args = readFileSync(join(runDir, "args"), "utf8");
		assert.equal(args.split(sessionFile).length, 3);
		assert.equal(args.split("first prompt").length, 2);
		assert.equal(readFileSync(sessionFile, "utf8"), "transcript sentinel");
	} finally {
		if (kind === "tmux" && process.env.TMUX_TMPDIR === runDir) execFileSync("tmux", ["kill-server"]);
		for (const key of ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "REX_BLOCK", "PATH", "PI_SUBAGENT_PI_EXECUTABLE"]) { if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]; }
		rmSync(runDir, { recursive: true, force: true });
	}
});
