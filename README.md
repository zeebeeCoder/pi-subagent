# Pi Subagent

Observable, persistent Pi subagents for independent reviews, investigations, and delegated implementation.

Each subagent has a dedicated Pi JSONL session. Inside Rex (with `REX_SESSION` and `REX_BLOCK`), the child opens in a new background window in the same session. The run stores its exact Rex block ID; `/subagent` focuses it and `stop` closes only that block. Inside nested tmux, tmux takes precedence. When the parent runs inside tmux, the child opens as a detached window in the parent's tmux session, named after the child and marked with the window option `@pi-subagent=<handle>:<launch-uuid>`. Outside either host, each child gets its own `pi-subagent-<handle>` session. The parent can inspect status, wait for durable results, steer active work, queue follow-ups, or attach directly to the child TUI.

## Requirements

- Pi
- Node.js 22.19 or newer
- Rex when running inside Rex, or tmux otherwise

## Install

Install the CLI and extension from the **same checkout** and disable any other pi-subagent extension first. For this local development branch, link the checkout rather than cloning upstream:

```sh
ln -s "$PWD" ~/.pi/agent/extensions/subagent
ln -s ../extensions/subagent/subagent.ts ~/.pi/agent/bin/subagent
```

Run `/reload` in an existing Pi session. The extension contributes its bundled skill automatically.

## Terminal host boundary

`terminal-host.ts` launches a command and returns its placement. Reveal, rename, inspect, and close dispatch on that recorded placement, not the current caller's environment. `placement.json` is written by the launcher separately from the child's state updates. Existing v1 tmux runs are read without migration. Pi still owns the run handle, inbox, transcript, and completion logic.

Run `npm test` for offline checks. `TEST_TERMINAL=tmux npm test` uses a private tmux server. From a Rex terminal, `TEST_TERMINAL=rex npm test` exercises real background launch, focus, rename, close, and relaunch with a disposable test child; focus briefly switches during the reveal check. Neither test sends a model request.

## Usage

Spawn with a descriptive name using the parent session's provider, model, and thinking level:

```sh
subagent spawn --name review --prompt "Review the current diff independently"
```

Names appear in the parent UI. Generated handles remain the stable identifiers used by management commands.

Override the model configuration when needed:

```sh
subagent spawn \
  --provider openai-codex \
  --model gpt-5.4-mini \
  --thinking low \
  --prompt "Find the relevant implementation"
```

Provide multiple prompt fragments and files:

```sh
subagent spawn \
  --file /tmp/spec.md \
  --prompt "Implement this specification" \
  --prompt "Run the targeted tests"
```

Restrict tools for a read-only investigation:

```sh
subagent spawn --tools read,grep,find,ls --prompt "Investigate the failure"
```

Manage a run by its generated handle:

```sh
subagent status a1b2c3
subagent rename a1b2c3 "error handling review"
subagent send a1b2c3 "Focus on error handling"
subagent send a1b2c3 --follow-up "Then summarize"
subagent wait a1b2c3
subagent stop a1b2c3
subagent list
```

Use `/subagent`, or Left on an empty prompt, to select and attach to an active child. The widget below the editor shows a summary line and, while any child works, one row per child: state, time in that state, its last tool call or reply, output tokens and cost.

When a child finishes, fails, or exits, the parent receives a `subagent-result` message with the reply and starts a turn if it is idle, so a parent does not need to block on `wait`. Children that finish together arrive in one message; a result that `wait` already printed is not sent again.

A child is finished only after `agent_settled`, with Pi idle, no queued steering or follow-up messages, and an empty subagent inbox. The check runs after settled handlers return, because another handler can request more work. The parent checks again before delivery. A turn end is not an exit: exit notices require a dead child PID, or a missing/dead tmux pane for older children without a PID.

Completion reports (including `wait`) avoid repeating a successful intercom `send` or `reply` to the parent in the same logical turn. The check reads the active transcript branch from the turn's starting leaf. Parent targets match the full session ID, a prefix of at least 8 characters, or the parent's session name. Failed sends, asks, other recipients, earlier turns, and failed/aborted final responses do not qualify. Nested intercom calls through codemode are recorded too.

The text rule is mechanical and case-sensitive. Collapse whitespace in both texts, then shorten the report if the final text is empty, is contained in one qualifying intercom message, or is **at most 80 characters and at most 20%** of that message's length. Otherwise keep the full report. A shortened report is one line, with the send time in UTC:

```text
review finished (reported over intercom at 2026-11-09T22:00:00.000Z)
```

Existing parents must `/reload` their extensions to pick up completion-report changes. Reload existing children too to get the new queue checks, PID tracking, turn boundaries, and nested-call tracking; newly spawned children use them automatically.

## Isolation

Optional spawn flags:

- `--tools <names>`: comma-separated tool allowlist
- `--no-extensions`: disable extension discovery while retaining the control bridge
- `--no-skills`: disable skills
- `--no-prompt-templates`: disable prompt templates
- `--no-context-files`: ignore repository instruction files

Nested subagents are disabled. Child sessions do not receive the subagent skill. Children survive `/reload`. When their spawning Pi session quits or is replaced, running children are suspended: the process stops, but transcript and metadata are kept. Resuming that parent session relaunches them idle with their full history. `subagent stop` removes the run metadata, but first moves its transcript into Pi's normal session store under `~/.pi/agent/sessions/` (or `$PI_CODING_AGENT_DIR/sessions/`). The command prints the saved path; use `pi --session <path>` to resume it. Automatic cleanup also keeps transcripts. If archiving fails, including when the destination already exists, cleanup keeps the run directory and reports the error.
