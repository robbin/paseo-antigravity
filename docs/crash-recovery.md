# Guarded ACP process crash auto-recovery

## Motivation and evidence boundary

Field logs (`acp-server-*.log` and Paseo `daemon.log`) showed `agy acp` occasionally exiting unexpectedly mid-turn with `exit code 1` (for example, `ACP server run error: read /dev/stdin: bad file descriptor` immediately after a tool confirmation). When the CLI process dies:

- The ACP transport closes and emits `session.turn(failed)` and `session.runtime_failed`.
- SSE stall recovery (`stall-recovery`) cannot recover this case because it operates only on a live transport (`transport.usable === true`) via `session.interrupt`.
- Long or unattended sessions stall in `error` until a user manually refreshes or sends a follow-up prompt to trigger `session/load`.

This feature adds an **opt-in** outer safety net (`crash-recovery`, disabled by default). It does not fix upstream `agy` CLI crashes; instead, it automatically reopens the same native session via `session/load` and sends a deduplicated continuation prompt under strict safety gates.

## Settings and live updates

Host-scoped setting ID `crash-recovery` (version `1`), registered in `index.server.ts` and editable in **Settings → Plugins → Better Paseo Antigravity**:

- `enabled`: `boolean`, default `false`
- `maxRetries`: integer `1–10`, default `3` (exponential backoff `2s → 4s → 8s`, capped at `60s`)

Changes apply immediately to active and new sessions without reloading the plugin. Disabling while a reconnect backoff timer is pending immediately cancels the reconnect and surfaces the original `session.runtime_failed` so Paseo can tear down the dead session cleanly.

## Safety gates

A reconnect is attempted **only** when all of the following hold:

1. `crash-recovery` is enabled and the current user round has remaining retries (`attempts < maxRetries`).
2. The session had an active turn when the process died (idle exits are never respawned; Paseo reopens idle sessions naturally on the next user prompt).
3. The session has a recorded `persistence` handle (`nativeSessionId` from either the initial `session.open` or `session.opened` / `session.persistence`), so reopening always calls `session/load` on the same conversation rather than starting an empty session.
4. The transport failure is structurally classified as an unexpected process exit or broken pipe (`kind: "process-exit" | "pipe"`). Sign-in (`auth`), protocol/frame (`protocol`), startup/spawn (`spawn`), and watchdog (`watchdog`) failures are never retried.
5. The user did not issue `session.interrupt` (Stop) or `session.close`.
6. At transport failure, no tool permission (`session/request_permission`) or interactive question (`elicitation/create`) awaited a response. If one did, Paseo surfaces the failure for manual recovery.

## Lifecycle and race handling

| Stage | Behavior / invariant |
| --- | --- |
| Capture crash | Intercept `session.runtime_failed` and rewrite the crashed turn's `session.turn(failed)` to `session.turn(canceled)` so Paseo clears active turn / pending permissions without spurious error pushes or `[System Error] Refresh...` messages. Invalidate any in-flight SSE stall chain on the same session to avoid duplicate notices. |
| Backoff | Schedule reconnect via exponential backoff (`2s → 4s → 8s`). Consume retry allowance before scheduling; never refund. |
| Close stale & reopen | Send internal `session.close` (suppressing internal `session.closed` / `request.completed`), then send internal `session.open` with `history: "skip"`, saved `persistence`, and the latest committed `model` / `mode` / `thinkingOption` / provider options (using the current configuration snapshot, including cleared values, and reusing MCP lazy proxy setup when enabled). Suppress internal `session.opened`, `session.ready`, `session.config`, `session.commands`, and any replay `timeline.item`. |
| Deduplicated continuation | After `session.ready`, send an internal `session.prompt` with an explicit anti-duplication instruction. The original prompt, attachments, and commands are never replayed. The continuation asks before repeating uncertain work. An automatic crash continuation is excluded from SSE stall auto-recovery, which can apply again on the next user-initiated turn. |
| Reopen failure / exhaustion | If reopening fails or retries are exhausted (`N/N`), emit a clear notice and surface `session.runtime_failed` so Paseo never holds a dangling dead session. |
| Concurrent host input | `session.interrupt` during backoff cancels reconnect and surfaces `session.runtime_failed`. A new user `session.prompt` during backoff skips backoff and automatic continuation, immediately reconnects the session, and runs the user's message on the fresh process. `session.close` during in-flight reconnect settles cleanly. Stop-capability queries wait for reconnect to settle, and late answers for the crashed process are dropped. |

## Observability and log hygiene

- Emits concise `session.notice` cards (`antigravity-crash-recovery-reconnecting`, `continuing`, `resumed`, `stopped`, `aborted`).
- Logs `[antigravity:crash-recovery]` with a strict metadata allowlist only (`sessionId`, optional `turnId`, `phase`, `attempt`, `maxRetries`, optional `exitCode` / `signal`). No prompt text, tool output, paths, credentials, or raw stderr are logged.
