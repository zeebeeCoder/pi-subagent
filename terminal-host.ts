import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

export type Request = { handle: string; name?: string; cwd: string; argv: string[] };
export type TmuxPlacement = { host: "tmux"; session: string; mark?: string; dedicated?: boolean };
export type RexPlacement = { host: "rex"; block: string; session: string };
export type Placement = TmuxPlacement | RexPlacement;
type Presence = "present" | "gone" | "unknown";
type Tui = { stop(): void; start(): void; requestRender(force: boolean): void };
export interface TerminalHost<P extends Placement> {
	launch(request: Request): P;
	inspect(p: P): Presence;
	reveal(p: P, tui: Tui): Promise<void>;
	rename(p: P, name: string): void;
	close(p: P): void;
	location(p: P, name: string): string;
}

function output(bin: string, args: string[]): string {
	const r = spawnSync(bin, args, { encoding: "utf8" });
	if (r.error || r.status !== 0) throw r.error ?? new Error(r.stderr.trim() || `${bin} ${args[0]} failed`);
	return r.stdout.trim();
}
const tmux = (...args: string[]) => output("tmux", args);
const rex = (...args: string[]) => output("rex", ["--autostart=false", ...args]);
const mark = "@pi-subagent";

/** A terminal may exist; keep the run record for inspection instead of retrying the launch. */
export class UnconfirmedLaunch extends Error {}
const windowName = (s: string) => s.replace(/[\s:.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "subagent";

// Resolve marks afresh. A stored tmux window ID may be recycled after a server restart.
function tmuxTarget(p: TmuxPlacement): string | undefined {
	if (!p.mark) return `=${p.session}`; // legacy dedicated session only
	for (const row of tmux("list-windows", "-a", "-F", `#{window_id}\t#{${mark}}`).split("\n")) {
		const [id, value] = row.split("\t");
		if (value === p.mark) return id;
	}
}
export const tmuxHost: TerminalHost<TmuxPlacement> = {
	launch({ cwd, handle, name, argv }) {
		const pane = process.env.TMUX && process.env.TMUX_PANE;
		const session = pane ? tmux("display-message", "-p", "-t", pane, "#{session_name}") : `pi-subagent-${handle}`;
		const args = pane ? ["new-window", "-t", `=${session}:`, "-n", windowName(name ?? `sub-${handle}`)] :
			["new-session", "-s", session, "-x", "120", "-y", "40"];
		const id = tmux(...args, "-d", "-P", "-F", "#{window_id}", "-c", cwd, "--", ...argv);
		const launchMark = `${handle}:${randomUUID()}`;
		try { tmux("set-option", "-w", "-t", id, mark, launchMark); }
		catch (error) { tmux("kill-window", "-t", id); throw error; }
		return { host: "tmux", session, mark: launchMark, dedicated: !pane };
	},
	inspect(p) {
		try {
			const panes = tmux("list-panes", "-a", "-F", `#{session_name}\t#{${mark}}\t#{pane_dead}`);
			return panes.split("\n").some(row => { const [s, m, d] = row.split("\t"); return d === "0" && (p.mark ? m === p.mark : s === p.session); }) ? "present" : "gone";
		} catch { return "unknown"; }
	},
	async reveal(p, tui) {
		const target = tmuxTarget(p);
		if (!target) throw new Error("Child window no longer exists");
		if (process.env.TMUX) { tmux("switch-client", "-t", target, ";", "select-window", "-t", target); return; }
		tui.stop();
		try {
			await new Promise<void>((resolve, reject) => {
				const child = spawn("tmux", ["select-window", "-t", target, ";", "attach-session", "-t", target], { stdio: "inherit" });
				child.on("error", reject).on("close", code => code === 0 ? resolve() : reject(new Error("tmux attach failed")));
			});
		} finally { tui.start(); tui.requestRender(true); }
	},
	rename(p, name) { if (p.mark) { const id = tmuxTarget(p); if (id) tmux("rename-window", "-t", id, windowName(name)); } },
	close(p) {
		try {
			const id = tmuxTarget(p);
			if (id) tmux(p.mark ? "kill-window" : "kill-session", "-t", id);
		} catch (error) {
			if (!(error instanceof Error && /no server running|no such file or directory|can't find session/i.test(error.message))) throw error;
		}
	},
	location(p, name) { return p.dedicated || !p.mark ? `Attach: tmux attach -t ${p.session}` : `Window: ${p.session}:${windowName(name)}`; },
};

const isRexId = (v: unknown, kind: string) => typeof v === "string" && new RegExp(`^${kind}:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`, "i").test(v);
export function isRexPlacement(p: Partial<RexPlacement>): p is RexPlacement {
	return p.host === "rex" && isRexId(p.session, "session") && isRexId(p.block, "block");
}
export const rexHost: TerminalHost<RexPlacement> = {
	launch({ handle, name, cwd, argv }) {
		const session = process.env.REX_SESSION;
		if (!session || !isRexId(session, "session")) throw new Error("Missing Rex parent session");
		const response = rex("run", "-s", session, "--cwd", cwd, "--shell=none", "--focus=false", "--label", name ?? `sub-${handle}`, "--json", "--", ...argv);
		try {
			const ids = JSON.parse(response).block_ids;
			const p = { host: "rex" as const, session, block: ids?.[0] };
			if (Array.isArray(ids) && ids.length === 1 && isRexPlacement(p)) return p;
		} catch { /* An unrecognized receipt is not evidence that launch failed. */ }
		throw new UnconfirmedLaunch(`Rex returned no unique block ID for ${handle}; inspect the session before retrying`);
	},
	inspect(p) {
		try { return rex("block", "ls", "-A", "-q", "--short=false").split("\n").includes(p.block) ? "present" : "gone"; }
		catch { return "unknown"; }
	},
	async reveal(p) { rex("block", "focus", p.block); },
	rename(p, name) { rex("block", "rename", "--", p.block, name); },
	close(p) { if (this.inspect(p) !== "gone") rex("block", "close", p.block); },
	location(p) { return `Block: ${p.block}`; },
};

export function launchTerminal(request: Request): Placement {
	return (!process.env.TMUX && process.env.REX_BLOCK && process.env.REX_SESSION ? rexHost : tmuxHost).launch(request);
}
// Bind only after discriminating the placement. Never select by caller environment for an existing child.
function terminal<P extends Placement>(host: TerminalHost<P>, p: P) {
	return { inspect: () => host.inspect(p), close: () => host.close(p), rename: (name: string) => host.rename(p, name),
		reveal: (tui: Tui) => host.reveal(p, tui), location: (name: string) => host.location(p, name) };
}
export function placedTerminal(p: Placement) { return p.host === "rex" ? terminal(rexHost, p) : terminal(tmuxHost, p); }
