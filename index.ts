import { existsSync, realpathSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openPicker, registerParent } from "./parent.ts";
import { hasInboxMessages, inboxDir, type InboxMessage, readMetadata, updateMetadata } from "./shared.ts";

const packageDir = dirname(fileURLToPath(import.meta.url));

function isInboxMessage(value: unknown): value is InboxMessage {
	if (typeof value !== "object" || value === null) return false;
	const message = value as Record<string, unknown>;
	return typeof message.message === "string" && (message.delivery === "auto" || message.delivery === "followUp");
}

export default function subagentExtension(pi: ExtensionAPI) {
	const runDir = process.env.PI_SUBAGENT_RUN_DIR;
	if (!runDir) {
		pi.on("resources_discover", () => ({ skillPaths: [join(packageDir, "skills")] }));
	}

	pi.registerCommand("subagent", {
		description: "Select and attach to a subagent spawned by this session",
		handler: async (_args, ctx) => openPicker(ctx),
	});

	if (!runDir) {
		// The spawn CLI is a separate Node process; only the extension sees the parent executable.
		process.env.PI_SUBAGENT_PI_EXECUTABLE = realpathSync(
			/^node(?:\.exe)?$/.test(basename(process.execPath)) ? process.argv[1] : process.execPath,
		);
		registerParent(pi);
		return;
	}

	let currentContext: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let processing = false;
	let sessionName: string | undefined;
	let turnActive = false;
	let settled = false;
	let settleTimer: ReturnType<typeof setTimeout> | undefined;

	const publishIdle = (): void => {
		const ctx = currentContext;
		if (!settled || !ctx || processing || !ctx.isIdle() || ctx.hasPendingMessages() || hasInboxMessages(runDir)) return;
		turnActive = false;
		settled = false;
		updateMetadata(runDir, { state: "idle" });
	};

	const syncSessionName = (): void => {
		const metadata = readMetadata(runDir);
		if (!metadata) return;
		const next = `subagent ${metadata.name ?? metadata.handle}`;
		if (next === sessionName) return;
		pi.setSessionName(next);
		sessionName = next;
	};

	const processInbox = async (): Promise<void> => {
		if (processing || !currentContext) return;
		syncSessionName();
		const queueDir = inboxDir(runDir);
		if (!existsSync(queueDir)) return;
		processing = true;
		try {
			for (const name of readdirSync(queueDir)
				.filter((entry) => entry.endsWith(".json"))
				.sort()) {
				const path = join(queueDir, name);
				let payload: InboxMessage;
				try {
					const value: unknown = JSON.parse(readFileSync(path, "utf8"));
					if (!isInboxMessage(value)) throw new Error("Invalid inbox message");
					payload = value;
				} catch (error) {
					unlinkSync(path);
					updateMetadata(runDir, {
						state: "error",
						error: error instanceof Error ? error.message : String(error),
					});
					continue;
				}

				updateMetadata(runDir, { state: "busy", error: undefined });
				try {
					if (currentContext.isIdle()) {
						pi.sendUserMessage(payload.message);
					} else {
						pi.sendUserMessage(payload.message, {
							deliverAs: payload.delivery === "followUp" ? "followUp" : "steer",
						});
					}
					unlinkSync(path);
				} catch (error) {
					updateMetadata(runDir, {
						state: currentContext.isIdle() ? "idle" : "busy",
						error: error instanceof Error ? error.message : String(error),
					});
					return;
				}
			}
		} finally {
			processing = false;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		currentContext = ctx;
		const metadata = readMetadata(runDir);
		if (!metadata) return;
		updateMetadata(runDir, {
			childSessionId: ctx.sessionManager.getSessionId(),
			pid: process.pid,
			sessionFile: ctx.sessionManager.getSessionFile() ?? metadata.sessionFile,
			state: ctx.isIdle() && !ctx.hasPendingMessages() && !hasInboxMessages(runDir) ? "idle" : "busy",
			suspended: undefined,
			error: undefined,
		});
		syncSessionName();
		if (!timer) {
			timer = setInterval(() => {
				void processInbox();
				publishIdle();
			}, 250);
			timer.unref();
		}
		void processInbox();
	});

	pi.on("before_agent_start", (_event, ctx) => {
		currentContext = ctx;
		settled = false;
		if (!turnActive) {
			updateMetadata(runDir, { turnStartId: ctx.sessionManager.getLeafId() });
			turnActive = true;
		}
		updateMetadata(runDir, { state: "busy", hasStarted: true, error: undefined });
	});

	pi.on("agent_start", (_event, ctx) => {
		currentContext = ctx;
		settled = false;
		updateMetadata(runDir, { state: "busy", hasStarted: true, error: undefined });
	});

	pi.on("tool_result", (event) => {
		if (event.toolName !== "intercom" || event.isError) return;
		if (event.input.action !== "send" && event.input.action !== "reply") return;
		const details = event.details as { delivered?: boolean; messageId?: string } | undefined;
		if (details?.delivered === true && typeof details.messageId === "string") {
			// Includes nested calls through codemode, whose tool results are not session entries.
			pi.appendEntry("subagent_intercom_report", { messageId: details.messageId });
		}
	});

	pi.on("agent_settled", (_event, ctx) => {
		currentContext = ctx;
		settled = true;
		// Other settled handlers can request more work. Check after all handlers return.
		if (settleTimer) clearTimeout(settleTimer);
		settleTimer = setTimeout(publishIdle, 0);
	});

	pi.on("session_shutdown", (event) => {
		currentContext = undefined;
		if (settleTimer) clearTimeout(settleTimer);
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		if (event.reason === "quit") updateMetadata(runDir, { state: "exited" });
	});
}
