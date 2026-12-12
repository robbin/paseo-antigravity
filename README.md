# Better Paseo Antigravity

A stability-first [Paseo](https://paseo.sh) plugin providing a hardened ACP provider and plan-quota usage source (`better-paseo-antigravity`) for Google's official Antigravity CLI (`agy acp` / `agy -p /usage`).

## Built for Long-Session Reliability

When running real coding agents for extended sessions, extra UI gimmicks matter far less than whether a session stays alive, stops cleanly when asked, and recovers cleanly from sleep or reconnects.

Paseo's built-in Antigravity provider can run into reliability issues during real-world sessions—such as premature stalls, hung cancellation requests, orphaned child processes, truncated large history replays, and swallowed error messages. Better Paseo Antigravity wraps the official `agy acp` binary on top of Paseo's official ACP SDK to fix these transport, lifecycle, and state-tracking issues without altering your CLI login, reading private session databases, or diverging from the official protocol.

### Stability at a Glance

![Better Paseo Antigravity plugin settings screen](./assets/settings-screen.png)

*Plugin settings under Settings → Plugins → Better Paseo Antigravity: Plan quota usage toggle (on by default) and optional SSE stall auto-recovery (off by default, with configurable timeout and retry limit).*

![Antigravity plan quota usage in Paseo](./assets/plan-quota-usage.png)

*Antigravity plan-quota windows (Gemini and Claude/GPT weekly & 5h limits) under Host → Usage → Plan usage.*

![Guarded SSE stall auto-recovery in Paseo](./assets/sse-stall-recovery.png)

*Live timeline view when guarded SSE stall recovery cancels a stalled upstream stream and resumes cleanly.*

| Failure mode | How Better Paseo Antigravity handles it |
| --- | --- |
| Upstream SSE silent stalls vs. legitimate waits | Optional SSE stall auto-recovery (**off by default** to avoid interrupting long thinking such as Extra High mode). Enable it in **Settings → Plugins → Better Paseo Antigravity** and configure silence timeout (`10–3600s`, default `300s`) and max retries (`0–10`, default `3`) with exponential backoff (`2s -> 4s -> 8s`). Foreground tools, approvals, replay and observed unfinished background jobs block recovery. Original user prompts are never replayed. |
| Hung stop/cancel & orphaned processes | Bounds explicit Stop delivery independently of the write queue, retains a 5-second fallback deadline per canceled target, followed by time-bounded graceful ACP close and detached POSIX process-group cleanup (`SIGTERM` → 1s grace → `SIGKILL`); on Windows, a `KILL_ON_JOB_CLOSE` Job Object terminates the whole tree, orphans included. |
| Cancel races & stale tool tracking | Ignores idle cancels, isolates `session/load` replay from live tracking, scopes cancel deadlines per target, and retires tools only on explicit tool-terminal events. |
| Swallowed root-cause errors | Records transport, watchdog, exit-code, and signal failure details before closing the stream so generic SDK errors never hide the real cause. |
| Broken large history replay | Uses `agy >= 1.5.15`'s protocol-ordered `session/load` boundary with fragmented UTF-8 decoding and backpressure safety; live updates appear immediately after restore. |
| Laptop sleep/wake false timeouts | Detects suspend and clock jumps (>5s timer gap), rebasing pre-sleep operations while preserving fresh post-wake deadlines. |

### Engineering Details

- Guarded SSE stall recovery (opt-in)
  - **Off by default** so long silent thinking turns (such as Extra High mode) are never prematurely canceled unless you opt in via **Settings → Plugins → Better Paseo Antigravity**.
  - When enabled, uses a configurable eligible inactivity window (`10–3600s`, default `300s`), not a total turn-duration limit. Live thought/text chunks restart the window; idle sessions, foreground tools, approvals, replay and observed unfinished background jobs stay protected.
  - Requests cancellation through the public SDK, retaining the existing 5-second delivery/target fallback. Only a normally canceled turn on a healthy transport can receive a new, visible anti-duplication continuation prompt after exponential backoff (`2s -> 4s -> 8s`); the original user prompt is never resent.
  - Permits up to the configured maximum continuations per user round (`0–10`, default `3`; `0` auto-cancels without continuing) whenever cancellation completes cleanly and all safety gates hold, stopping cleanly once retries are exhausted. Stop, new user input, turning the setting off (which irreversibly invalidates in-flight or pending continuations), and connection failure invalidate pending continuation immediately. Settings are host-scoped and apply live without reloading the plugin (enabling mid-turn starts a fresh silence window; lowering the threshold keeps currently accumulated silence and may trigger on the next poll).
- **Reliable cancellation and process-group cleanup**
  - Enforces a 5-second fallback deadline for canceled prompts, foreground tools and approvals, including restored approvals without an active turn.
  - Performs a time-bounded graceful ACP close (5-second grace) followed by detached POSIX process-group cleanup (`SIGTERM` with 1-second grace, then `SIGKILL`). On Windows the CLI runs inside a `KILL_ON_JOB_CLOSE` Job Object, so cleanup reaches every descendant, including orphaned grandchildren that `taskkill /T` would miss.
  - Handles `ESRCH` and `EPERM` races safely so exited leaders never cause infinite waits or stray signals.
- **Cancel race and stale tool-call protection**
  - Ignores idle cancel requests so they cannot poison or kill a subsequent turn.
  - Keeps `session/load` history replay out of live tool-call tracking.
  - Tracks cancellation targets individually: completing an old canceled request releases its deadline without affecting later requests; repeated cancellation does not postpone an existing target's deadline.
  - Retires tools only on explicit ACP or SDK tool-terminal events. A foreground turn completing does not clear background tools preserved by the SDK for a follow-up turn.
- **Preserved root-cause error messages**
  - Records the underlying transport or watchdog failure reason before closing the stream, including an unexpected exit code or signal when available.
  - Replaces generic SDK errors (`ACP transport closed unexpectedly`, `Connection closed`, `ACP turn failed`) with the actual cause without overwriting meaningful upstream errors.
- **Protocol-ordered history replay and live restoration**
  - Requires `agy >=1.5.15`, which finishes history before the `session/load` response. Preserves that wire order without waiting for a silent output stream.
  - Keeps fragmented UTF-8 decoding and backpressure handling. After restoration, live messages and tool updates are no longer suppressed until the next user prompt.
- **Host sleep and wake resilience**
  - Detects system suspend or clock jumps (>5-second timer gap), including operations started in the final timer slice before suspension. Old or future-dated timestamps are rebased while fresh post-wake operations retain their deadlines.
- **EOF, EPIPE, and backpressure safety**
  - Flushes `StringDecoder` and parses trailing newline-free frames on EOF.
  - Avoids discarding queued replies on `EPIPE` and respects consumer backpressure without manufacturing premature EOF.
- **Official ACP compatibility, provider diagnostics, and plan-quota reporting**
  - Reuses your existing `agy` login, config, and environment (`GEMINI_HOME`, `SSH_*`, and `BROWSER` are never overwritten).
  - Keeps per-model thinking options, slash commands, skills, native/MCP tool-call mappings, and opt-in `Full access` mode.
  - Restores real CLI version + ACP handshake diagnostics in provider status checks and on-demand plan-quota reporting in **Host → Usage → Plan usage** via the official `agy -p /usage --output-format json` command (on by default, with a live toggle in **Settings → Plugins → Better Paseo Antigravity**).
  - Status probes share a ~95-second cold-start budget across version checking and handshake, and preserve recognized sign-in diagnostics without exposing authorization URLs.

## Shared catalog discovery

Ordinary official `agy acp` launches now share Paseo's model/mode/thinking catalog across the global target and workspaces with the same executable, arguments and environment. This reduces repeated discovery sessions and cold starts during background refresh. Custom launch arguments, wrappers and known relative configuration paths conservatively keep per-workspace discovery; actual session working directories are unchanged.

This does not disable periodic refresh or delete historical empty conversations. External login/settings changes and same-path CLI updates still require Refresh or the next background refresh. See [supported launch shapes, fallback rules and tests](./docs/catalog-discovery.md).

## Diagnosing a quiet session

Field investigations using `acp-server-*.log`, `daemon.log` and Mihomo's live connection table identified an upstream defect: the TCP connection remains `ESTABLISHED`, but Google's `daily-cloudcode-pa.googleapis.com` `streamGenerateContent?alt=sse` can emit some reasoning and then stop sending SSE data without `END_STREAM`. The closed-source `agy` client lacks an SSE inter-chunk idle-read timeout, leaving `session/prompt` pending and Paseo showing `running`. This is the combination of Google server-side SSE silence and the missing `agy` timeout, not a bug originating in this plugin. The plugin adds an outer recovery safety net, not a repair of Google's service or a private endpoint integration.

Long thinking alone is not evidence of deadlock. The existing approximately 120-second `[antigravity:quiet]` snapshot remains diagnostic-only and independent of recovery. SSE stall auto-recovery is **disabled by default**; when enabled in **Settings → Plugins → Better Paseo Antigravity**, the separate recovery policy requests cancellation after the configured silence timeout (default 300 seconds) and reports its progress through `session.notice`. Inspect plugin logs in Paseo Settings → Plugins → Logs.

The snapshot reports observed state, not a diagnosis of the model service:

- `pendingWrite` / `pendingWriteAgeMs`: a local write has not completed. Even a completed write does not prove that the CLI read or processed it.
- `openPrompts > 0`: native prompt responses are still outstanding; thinking, tools, approvals or the upstream service may be involved.
- `openPrompts === 0` while the turn remains active: the native prompt has returned, but the SDK may still be waiting for tools or other completion signals. A subsequent steer can increase this count again.
- An existing empty/tool-only end notice means the turn ended without the expected final text, rather than necessarily still running.

`[antigravity:stop]` logs track explicit Stop requests separately. Stop now has a local request-delivery fallback (5 seconds by default, plus timer scheduling), independent of the blocked write queue. SDK completion does not release this deadline until the cancel's local pipe write also succeeds; a completed native turn or a large blocked approval/form reply cannot bypass it. This does not prove that the CLI processed the cancel. Once the cancel reaches the transport, the existing per-target cancellation deadline still applies. These phases can overlap or run in sequence, followed by process-group cleanup; this is not a promise that every Stop finishes within exactly 5 seconds. Rejected and truly idle Stop requests must not arm a new deadline; a pending local write is still work even if the turn has ended. A prompt still queued inside the SDK, with no started turn or observed cancellable work, remains outside this new guarantee.

Recovery has three safety gates:

1. Only a live SDK turn with exactly one unresolved wire prompt, no foreground tools, no approvals, no replay and no Stop intent can accumulate the silence window (default 300 seconds when enabled). Known background launches (`run_command` background output / `IsDaemon`, `invoke_subagent`, `schedule`) remain protected independently of their launcher row. A completed launcher is not proof of a completed job. Deferred/steered SDK turns are excluded. Sleep/clock jumps rebase the clocks.
2. Cancellation uses the public `session.interrupt` API, which sends ACP `session/cancel`. After both cancellation delivery and the SDK `canceled` turn with native `cancelled` response, a deduplicated public `session.prompt` may start after exponential backoff (`2s -> 4s -> 8s`, up to 3 continuations per user round). It instructs the agent to use existing tool results and disk state and never repeat successful writes, commands or external actions. Exhausting `N/N` (default 3/3) stops cleanly; user Stop/new messages or an unhealthy transport cancel the continuation plan immediately.
3. A successful recovery emits three concise notices: cancellation requested, continuation started, and a lightweight `info` resumed-work confirmation once the model produces its first thought, text, or tool activity. Normal completion writes only `[antigravity:recovery]` logs, while abandoned recovery and exhausted retries retain abnormal-state notices. Logs contain only allowlisted scalar metadata, never prompt/reasoning/tool contents, task IDs, paths, credentials or raw stderr. This does not sanitize every error originating in the SDK.

The wrapper consumes internal continuation `session.prompt_result` receipts after cleaning the replacement queue and binding the turn. Host-originated receipts and the SDK's visible `session.turn` / `timeline.item` events are preserved.

If recovery is blocked or exhausted: note the time and last activity, press Stop if still running, and reopen/restore only if the connection closed. Check completed actions before manually continuing. Sending a new message overrides pending recovery but can itself queue or replace work. The anti-duplication prompt is a model instruction, not an exactly-once execution guarantee.

Background guards have two scopes. Ordinary non-daemon background `run_command`, `invoke_subagent` and one-shot `schedule` protect the current turn. Only after native `end_turn` and normal SDK completion without cancellation/replacement does the next user turn clear them. Field evidence from `agy 1.5.18` shows such jobs can finish by independent system callback without a same-call numeric exit update. Live `IsDaemon === true` or periodic `schedule` with nonempty `CronExpression` keep transport-scoped protection until an explicit same-call numeric exit/terminal update or transport closure. History replay never creates background guards, including from old daemon/cron records; restored jobs need new live evidence. Abnormal endings do not discharge turn scopes. Unknown background work cannot be proven absent through ACP, and manual intervention may still be necessary. Fully silent thinking beyond the threshold is also indistinguishable from a stall when all gates pass. See [the design and SDK contract notes](./docs/sse-stall-recovery.md). A source change does not update the plugin already loaded in the daemon.

## Requirements

- **OS**: macOS, Linux or Windows (Windows uses a Job Object helper compiled once with the built-in PowerShell `Add-Type`)
- **Paseo**: `>=0.17.3`
- **Antigravity CLI**: Official `agy` `>=1.5.15`, installed and signed in on the daemon host

## Installation

Make sure plugins are enabled on your Paseo daemon (**Settings → Plugins → Enable plugins**).

### Via Paseo App (Settings)

1. Open Paseo and go to **Settings → Plugins → Plugin source**.
2. Paste the repository URL or Git shorthand:
   - `https://github.com/robbin/paseo-antigravity`
   - or `git:robbin/paseo-antigravity`
3. Click **Install plugin**.

### Via Paseo CLI

```bash
paseo plugin install git:robbin/paseo-antigravity
```

To update later:

```bash
paseo plugin update better-paseo-antigravity
```

## Usage

1. Create a new agent in Paseo and select **Better Paseo Antigravity** as the provider.
2. Choose your model, thinking level, and permission mode (`Full access` is available as an opt-in mode and is not enabled by default).
3. Existing sessions created with Paseo's built-in Antigravity provider are not automatically migrated.
4. *(Optional)* Configure plugin settings in **Settings → Plugins → Better Paseo Antigravity**:
   - **Plan quota usage** (default: **On**): Shows Antigravity plan-quota windows (e.g., Gemini and Claude/GPT weekly and 5h limits) under **Host → Usage → Plan usage** using the local official `agy -p /usage --output-format json` command. Toggling off immediately cancels in-flight `agy -p /usage` runs, stops new calls, and omits the source from subsequent discovery without reloading the plugin (previously cached reports in Paseo may remain visible until refreshed or the 5-minute cache expires). Re-enabling advances the input generation so the next discovery fetches fresh quota instead of reusing a disabled-state cache entry.
   - **Enable SSE stall auto-recovery** (default: **Off**): Disabled by default so long silent thinking turns in High / Extra High mode are never prematurely canceled. Toggling saves immediately.
   - **Silence detection timeout (seconds)** (default: **300**, range **10–3600**): Shown when enabled. Counts only eligible silence with no foreground tools, approvals, replay, or observed unfinished background jobs. Increase further (e.g. `450–600`) for longer Extra High thinking turns.
   - **Maximum continuation retries** (default: **3**, range **0–10**): Shown when enabled. Permits up to this many deduplicated continuations per user round with exponential backoff (`2s -> 4s -> 8s`) while safety gates hold. Set to `0` to auto-cancel without continuing.
   - **Apply parameters**: Changes are stored per daemon host and apply immediately to active and new sessions without reloading the plugin, with explicit **Save changes**, **Reset defaults (300s / 3)**, and cross-client conflict reload.
   - **Proxy the injected Paseo MCP tools** (default: **Off**): Usually unnecessary on agy >= 1.5.26, which natively lazy-loads client MCP tools; retained for older versions that silently drop large session-injected tools. See [Paseo MCP Lazy Proxy](#paseo-mcp-lazy-proxy-opt-in).
   - **Directly listed tools**: Shown when the proxy is enabled. Tool names separated by commas or spaces (up to 32) that stay listed under their own names; the default is eight Paseo orchestration tools. Tools contributed by other plugins are never assumed, so add them here yourself. Applies to sessions created or reconnected afterwards; an open session keeps its tool list.

## Optional custom providers

Add as many entries as needed under `agents.providers` using `better-paseo-antigravity-<name>`. Start the name with a lowercase ASCII letter or digit and use only lowercase ASCII letters, digits and hyphens. No numbered slots are required. Reserve this prefix for this plugin. The main provider remains `better-paseo-antigravity`.

At startup or plugin reload the server reads and parses `$PASEO_HOME/config.json` (default `~/.paseo/config.json`) locally. Discovery uses only provider IDs, `enabled` and `extends`; it does not persist, log or transmit the file contents. Paseo still resolves commands and environments. If the file is missing, unreadable or invalid JSON, the plugin registers only its main provider.

Merge entries like these into your existing configuration (use your own absolute paths):

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-work": {
        "label": "Antigravity · Shared brain",
        "command": ["/absolute/path/to/agy-wrapper", "acp", "--disable-telemetry"],
        "env": {
          "ANTIGRAVITY_HOME": "/absolute/path/to/secondary-profile"
        }
      },
      "better-paseo-antigravity-research": {
        "label": "Antigravity · Research",
        "command": ["/absolute/path/to/wanda", "-p", "research", "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"]
      }
    }
  }
}
```

Omit `extends`. The plugin skips entries with that field or `enabled: false`; `extends: "acp"` selects generic ACP without this plugin's hardening. Use `label` for the display name, `command` to replace the entire launch command, and `env` for wrapper/profile configuration. Finish active sessions, then run `paseo reload` followed by `paseo plugin reload better-paseo-antigravity` (use the installed plugin ID). Adding, removing or renaming entries requires plugin reload. A renamed ID is a new provider identity.

All providers use the same hardened provider implementation and host-level `stall-recovery`, `mcp-lazy-proxy`, and `usage-quota` settings; no extra settings page is added. Catalog identities are separated by provider ID, while unknown wrappers still use per-target discovery. A custom provider ID alone does not isolate login state: configure the wrapper/environment for a separate account if needed, and only use trusted wrappers/proxies because they receive session data and the launch environment.

The wrapper must preserve the official CLI contract: the launch arguments must contain `acp`, version probes replace `acp` and following arguments with `--version` (reporting the underlying `agy >=1.5.15`), and plan usage replaces them with `-p /usage --output-format json`. Any prefix arguments are preserved. ACP stdout must remain protocol-only. Each provider owns a separate usage source and launch cache. Global discovery queries only the main provider. Custom providers report quota when Paseo supplies their session launch, never falling back to the main account when it is absent. The same login may appear and be queried separately under different providers. The custom ACP data-directory guard applies to each source. If a wrapper cannot serve usage, the shared Plan quota toggle disables queries for all entries.

## Plan-Quota Usage & Terms of Service (`v0.7.0`)

In `v0.4.0`, plan-quota queries were removed because Google Antigravity's earlier Terms of Service wording was ambiguous about headless CLI invocation. On December 1, 2026, Google updated the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) to explicitly permit running the unmodified official Antigravity harness through its supported interfaces—including wrapping it with a third-party UI via ACP and running the Antigravity CLI in headless mode—and confirmed that any Antigravity terms enforcement affects only Antigravity access with an appeal path rather than the broader Google account.

Starting in `v0.7.0`, plan-quota reporting is restored under **Host → Usage → Plan usage**:

- **How it works**: Runs the unmodified local official `agy -p /usage --output-format json` command on demand when Paseo queries usage (with Paseo's built-in 5-minute cache, a bounded 18-second timeout backed by POSIX process-group `SIGTERM` → `SIGKILL` cleanup, zero token consumption, and no saved conversation records created). API key sign-ins (`GEMINI_API_KEY`) degrade cleanly to an unavailable `no_quota` report instead of an error.
- **Live toggle & fail-closed safety**: Enabled by default on a clean install via host-scoped `usage-quota` settings under **Settings → Plugins → Better Paseo Antigravity**. Turning it off immediately cancels in-flight runs, discards late results, stops new calls, and removes the source from subsequent discovery without reloading (previously cached host reports may persist until refreshed or the 5-minute TTL expires; re-enabling changes the input generation to bypass stale disabled-state cache entries). If the saved `usage-quota` settings file is corrupted or unreadable, the source fails closed and never runs `agy -p /usage` until settings are reloaded or reset.
- **Privacy & boundaries**: Does not extract OAuth tokens, read private SQLite databases, or call private endpoints. Raw CLI stdout/stderr and credentials are never echoed in error diagnostics; custom ACP data-directory flags (`--app-data-dir`, `--gemini-dir`, `--cli_dir_name`) fail safely instead of querying the default account.

## Paseo MCP Lazy Proxy (opt-in)

agy >= 1.5.26 already lazy-loads client MCP tools through native `call_mcp_tool`; these versions usually do not need this proxy. If enabled, the proxy supports double-wrapper unwrapping in approvals, timeline rows and session/load replay, but still adds an extra `tool_search` round trip.

Older `agy acp` versions load every MCP tool they receive through ACP `session/new` / `session/load` eagerly, and once the shared tool budget is exceeded they silently drop the largest schemas instead of deferring them ([google-antigravity/antigravity-cli#1530](https://github.com/google-antigravity/antigravity-cli/issues/1530), still reproducible on `agy 1.5.20`). With Paseo's injected `paseo` server (50+ tools, about 35 KB of schema) a session can lose tools such as `create_agent` without any error.

The lazy proxy is a temporary compatibility layer for that defect. It is off by default and meant to be turned off again once upstream fixes it. When enabled, sessions created or reconnected afterwards get:

- **Scope**: only the `paseo` server that Paseo itself injects is proxied, for both `session/new` and `session/load`. It is recognized by shape, using the daemon's own rule (HTTP, path `/mcp/agents`) plus a loopback check; the host gives plugins no provenance mark. Every other MCP server passes through unchanged, including a server that merely shares the name. A session that also has an MCP server named `paseo_tool` is left unproxied with a notice, because `agy` would give that server's `call` tool the same wire name as the proxy's `tool_call`.
- **Tool interface**: a short, editable list of tools stays listed under their own names. Everything else is reached through two meta-tools: `tool_search` returns matching tools, and `tool_call` runs a tool by exact name. The best match of a search always carries its input schema; later matches may be listed without one (named in `schemaOmitted`) to keep the result small, and searching for such a tool by its exact name returns its schema. Both meta-tools cover every tool of the session, including the directly listed ones, so a tool that `agy` still drops stays reachable. Nothing is cached: each meta-tool call re-reads the session's current list from Paseo, follows paging, and fails as a whole if any page fails or returns a malformed cursor (a missing, `null` or empty cursor ends the list). A `tool_call` can never reach a tool the session could not already call. Calls to any other tool name are forwarded unchanged and accepted or refused by Paseo exactly as without the proxy.
- **Approvals**: the granularity is unchanged. A proxied call is rewritten to the real tool before anything else sees it, so the approval card, the timeline and history replay show `paseo.<tool>` with its real arguments. The card and the proxy read a `tool_call` with the same parser, and the arguments shown are exactly the arguments forwarded; a call the card cannot show as a real tool is refused by the proxy rather than run. Lasting options (`allow_always`, `reject_always`) are removed from a `tool_call` approval because they would cover every tool behind the meta-tool. Live calls, and any approval that can still be answered, are rewritten only in a session that has the proxy, so a session without it is never touched; replayed history rows are rewritten either way, so they stay readable after the setting is turned off.
- **Stable meaning**: before `agy` is given the proxy's address, the proxy reads Paseo's tool list once itself. If Paseo already has a tool named `tool_search` or `tool_call`, the proxy is not used for that session: it opens with the full Paseo tool list and a notice. Otherwise both names are the proxy's for as long as the session lives, so an approved call is never redirected to a different tool. If Paseo later gains a tool of its own with one of those names, that tool stays hidden in the session, with a notice, until the session reconnects.
- **Lifecycle**: the proxy is a loopback HTTP listener inside the plugin process, one per session, guarded by a random per-session secret. It starts no child process and closes with the session's `agy` transport: on close, cancel-retirement, crash, failed open and plugin shutdown. A proxy that is still starting when the plugin shuts down is stopped before the shutdown completes. The session's upstream address and credentials stay in memory and are never logged, and sessions never share a connection.
- **Failures**: a call is forwarded exactly once and never retried. If the proxy cannot start, or cannot read Paseo's tool list within five seconds, the session opens with the full Paseo tool list and a notice. While a session's proxy is starting, later requests for the same session wait, so they reach the SDK in the order they were sent. A session ID is taken from the moment its open is received, so a second open of the same ID is refused instead of starting a second `agy` and proxy.

Costs and limits:

- Reaching a deferred tool takes one extra `tool_search` round trip and, outside Full access, one more approval.
- The proxy greatly lowers the risk of dropped tools but cannot rule it out: the budget is shared with skills, plugins and other MCP servers.
- The default list and the 16 KB direct budget are provisional. Sizes are JSON bytes of the listed tool definitions, not billed tokens.

| Listed tool definitions (JSON bytes, computed from the catalog) | Proxy off | Proxy on |
| --- | --- | --- |
| Stand-in catalog used for the live `agy 1.5.20` runs, 2 direct tools | 54 tools, 35,078 B | 4 tools, 4,564 B |
| Paseo `0.18.2` top-level catalog, default 8 direct tools | 43 tools, 25,126 B | 10 tools, 9,740 B |

## Exact MCP tool preapproval (`permission.tool_policy`)

Paseo can open an agent with a list of exact MCP tools it may run without asking, for example an agent started from a Linear issue that may read and comment on that issue. Without this capability Paseo refuses to start such an agent on Antigravity ("cannot preapprove exact MCP tools").

- The plugin offers `permission.tool_policy` when Paseo offers it. The SDK's ACP adapter cannot take a policy, so the plugin keeps the grants and answers matching approvals itself, below the SDK.
- Only an exact `(server, tool)` grant is answered, and always with `allow_once`, never a lasting option. Every other approval reaches Paseo as before. Each answered approval is logged as `[antigravity:tool-policy]` with the session, server and tool names.
- `agy` 1.5.26 asks for every MCP call as `call_mcp_tool` with `ServerName` and `ToolName` in its input; these match only when `ServerName` is exactly one of the session's configured servers. `npm run test:live:tool-policy -- --confirm-live` checks this against the real CLI with a local stand-in MCP server.
- Older `agy` names MCP tools `mcp_<server>_<tool>` and may rewrite a server name (`team.ops` as `team_ops`). A name is answered only when exactly one of the session's servers can claim it under any of those forms; otherwise it asks. A session with a server name outside ASCII letters, digits, `_`, `.` and `-` answers nothing itself, because how `agy` rewrites such a name is not known.
- A proxied `tool_call` (Paseo MCP lazy proxy) is answered only when the request itself names the granted Paseo tool, never from a target remembered from an earlier row.
- From the moment Stop is asked for until the next prompt, nothing is answered here; the SDK answers as cancelled.
- The grants add to the chosen permission mode the way Claude's `allowedTools` do. `Full access` still approves everything, as before.

## Known Boundaries

- Earlier than `agy 1.5.15` is unsupported; provider status and each new connection check the minimum version. `1.5.16` is recommended for its upstream subagent approval/question forwarding fix, but is not required.
- The provider sends `antigravity.systemPrompt.append` only on `session/new` because `agy` persists it and stacks repeated appends on `session/load`. Resumed or externally imported sessions keep their persisted prompt; later `daemon.appendSystemPrompt` or prompt-plugin changes apply only to new sessions.
- Full access is an SDK auto-approval mode backed by native default, not native Auto. Ambiguous allow options (including repeated allow_always kinds) fall back to manual approval. Ordinary tool permission replies do not provide a general free-text answer channel; concurrent tool approvals sharing a toolCallId may collide. Steering is available only in SDK-deferred turns, not necessarily while a native background prompt remains open.
- On Paseo `>=0.18.2`, the host ACP SDK maps supported `elicitation/create` forms to native question cards (single-select, multi-select and free text), including in Full access mode, which never auto-answers them. The plugin protects pending session-scoped forms from SSE stall recovery, tracks concurrent requests independently by wire ID, and restarts the silence window only after all pending input is answered. Unsupported schemas and URL-mode forms remain the SDK's responsibility. Older supported hosts do not gain question cards from this patch; the `0.17.3` development pin does not override the host's runtime SDK. The maintainer verified desktop question selection, cancellation and a six-minute pending-question wait with recovery enabled after reloading the latest plugin through the real `agy` CLI. Mobile question-card verification remains pending; see `VALIDATION.md` for the manual-test scope.
- On restored-approval Stop timeout, the SDK releases permission promises and emits runtime failure. Actual host/UI dismissal has not been validated.
- Commands remain executable. Explicit classification is preserved; when ACP omits it, known built-in names default to commands and other names to skills, enabling inline `/` skill completion just like Paseo's built-in Antigravity provider.
- Does not create a custom OAuth flow, model-service proxy, or credential store; sign in using the official `agy` CLI on the host. The optional MCP lazy proxy creates per-session loopback HTTP listeners for Paseo tool calls only; upstream session headers stay in memory and are not logged or persisted.
- Does not read private Antigravity SQLite databases, inboxes, or raw transcripts.
- Never blindly replays the original user prompt. Only guarded SSE-stall cancellation can produce a distinct anti-duplication continuation (at most one per stall, up to the configured limit per user round, default 3); disconnects, user Stop, errors and non-`cancelled` endings cannot.
- Existing notices remain in timeline history. Recovery adds explicit lifecycle notices, not periodic waiting reminders. Its output and terminal events use the SDK's normal timeline/turn machinery; real desktop/mobile UI validation remains pending.
- The Paseo MCP lazy proxy changes how deferred tools are discovered and called; it is not a transparent proxy. `agy 1.5.20` offers only one-time approval for MCP calls, so lasting-approval behavior behind `tool_call` could only be covered by mock tests. A maintainer-run read-only smoke test on Paseo `0.19.1` and `agy 1.5.24` completed `tool_search` then `list_profiles` in native `auto` mode, with two user-reported approvals and the real tool name in the timeline. This does not validate every settings interaction, approval-card fields/buttons, resumed history, or mobile rendering; see `VALIDATION.md`.
- In history replay, proxied calls are recognized by their wire name (`mcp_paseo_tool_call`) and `{ name, arguments }` input, because replayed frames carry no record of whether the proxy was on. If Paseo ever ships a tool of its own named `tool_call`, replayed calls of it would be displayed as the tool named in their input, except in a session where the enabled proxy found that tool at start: there the history is replayed as recorded. This affects replayed history only; live calls and their approvals are rewritten only for a session that has the proxy, and the proxy is never used for a session whose Paseo tool list has such a tool.
- `agy` reserves `toolSummary`: it adds that field beside every tool's arguments, never sends it to the tool, and Paseo hides it. The proxy treats a `toolSummary` inside a proxied call's arguments the same way and does not forward it, so a proxied call delivers exactly what a direct call of that tool would, and exactly what the approval card shows. A Paseo tool that needs an argument of that name cannot receive it through `agy` either way.
- See [VALIDATION.md](./VALIDATION.md) for the test matrix and verification notes.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
```

The baseline suite uses SDK `0.17.3`. Run the separate question-card suite against pinned SDK `0.20.3` with a local mock ACP CLI (no account or model calls):

```bash
pnpm --dir tests/sdk-current install --frozen-lockfile --ignore-scripts
pnpm test:questions
pnpm test:current
```

The isolated dependency tree avoids incompatible SDK peer versions. Its test-only module hook injects the newer public SDK into the actual plugin provider, as the host does; baseline dependencies are unchanged. `test:questions` runs question-card and Stop pressure scenarios; `test:current` runs the full regression suite plus question integrations against `0.20.3`. Newer SDKs strip unknown input fields, so the pressure suite uses a genuinely invalid known field there while retaining the baseline's rejection/rollback case. See `VALIDATION.md` for results and the Stop delivery fix found during review.

MCP tool presentation follows upstream Paseo #12492: qualified calls and native `call_mcp_tool` wrappers carry optional `{ server, tool }` identity, and wrappers show their actual arguments rather than a shell card. The plugin does not check the host version or import newer-only SDK exports. Paseo `>=0.20.3` carries the identity through timeline rows and approvals; older hosts keep their existing approval behavior. Unknown or ambiguous qualified names are not assigned an identity. This changes presentation only, not tool execution, approval policy, or the minimum supported Paseo version.

On Windows (also run in CI by `.github/workflows/windows.yml`) the same suites apply. Tests that exercise POSIX-only behavior (signal exit status, execute bits, shebang scripts, POSIX path semantics) skip there with a stated reason; grep `posixOnly(` for the list. The pipe-lifecycle tests in `tests/windows-job.test.ts` compile a native CLI fixture and need `gcc` on `PATH`. Locally they skip without it, but CI fails instead.

To run the live integration test against your local signed-in `agy` CLI:

```bash
pnpm test:live --confirm-live
```

To compare a real `agy` session with the Paseo MCP lazy proxy off and on (one small prompt each; the `paseo` server is a local stand-in with harmless echo tools unless `--upstream` is given):

```bash
pnpm test:live:mcp-proxy --confirm-live [--mode full-access|auto] [--only off|on]
```

## License

Portions derived from Paseo's ACP provider patterns remain under the Apache License 2.0 (see [LICENSE-Paseo](./LICENSE-Paseo)).
