# Better Paseo Antigravity

A stability and reliability enhancement over Paseo's built-in Antigravity ACP provider. Better Paseo Antigravity wraps the same official, locally signed-in `agy acp` CLI through Paseo's official ACP SDK, focusing on fixing transport, lifecycle, cancellation, and state-tracking bugs that occur in long coding sessions—without feature bloat, modifying your CLI login, touching private session databases, or diverging from the official protocol.

## Comparison with the built-in Antigravity ACP provider

Both providers run the official `agy acp` CLI on top of Paseo's ACP SDK and share the same model selection, thinking options, slash commands, skills, tool approvals, and session resume workflow. Better Paseo Antigravity hardens the layer between Paseo and `agy acp` so long-running sessions stay stable and recover cleanly where the built-in ACP provider can stall, drop errors, or leak processes.

| Built-in Antigravity ACP provider issue | Better Paseo Antigravity enhancement |
| --- | --- |
| Upstream SSE silence while TCP remains connected | Optional SSE stall auto-recovery (off by default to protect long thinking such as Extra High mode). Enable it in Settings → Plugins → Better Paseo Antigravity with configurable silence timeout (`10–3600s`, default `300s`) and maximum retries (`0–10`, default `3`) using exponential backoff (`2s -> 4s -> 8s`) while safety gates hold. Foreground tools, approvals, replay and observed unfinished background jobs block recovery. |
| Hung stop/cancel requests and orphaned processes | Bounds explicit Stop delivery independently of a blocked write queue, targets only the in-flight requests, foreground tools, and approvals active at cancel time (including restored approvals without an active turn) with a 5-second fallback deadline, and runs a time-bounded graceful ACP close followed by detached POSIX process-group cleanup (a Job Object on Windows). Later requests never inherit an old cancel deadline. |
| Swallowed root-cause errors on disconnect | Captures the underlying transport, watchdog, exit-code, or signal diagnostics before closing the stream so generic SDK errors do not hide the real cause. |
| Truncated or stalled large history replays | Follows the native `session/load` boundary in `agy >= 1.5.15`, preserving wire order, fragmented UTF-8 decoding, and backpressure without waiting for stream silence. Live updates appear immediately after restore without requiring a new prompt. |
| False timeouts after laptop sleep/wake | Detects host suspend and clock jumps (>5s timer gap), rebasing pre-sleep work (including work started in the final timer slice before suspend) while keeping fresh post-wake deadlines intact. |
| Background tools cleared when a turn finishes | Foreground tool-row tracking still retires only on explicit tool-terminal events. Separate recovery guards distinguish ordinary turn-scoped async work from live persistent daemon/cron jobs. |
| Unverified CLI readiness or vague status errors | Provider status checks verify the `agy` CLI version (`>=1.5.15`) and perform an ACP handshake within a shared ~95-second cold-start budget, reporting recognized sign-in failures without printing authorization URLs. |

## How it works

Select Better Paseo Antigravity when creating a new agent. Existing sessions created with the built-in Antigravity provider are not migrated. Models, thinking options, slash commands, skills, tool approvals, and session resume continue to use the Paseo ACP SDK. Full access mode is opt-in and disabled by default. The original user prompt is never automatically replayed. Only a guarded stall cancellation may start a separate, visible continuation prompt (at most one per stall, up to the configured limit per user round, default 3); disconnects, user Stop and errors do not trigger retries.

MCP calls identify their server and tool when the name is unambiguous, and native `call_mcp_tool` wrappers show the actual tool arguments instead of a shell card. Paseo 0.20.3 and later carry this identity into timeline rows and approvals; older hosts retain their existing approval behavior. This changes presentation, not tool execution or permission policy.

### Why SSE recovery is needed

Field investigations using `acp-server-*.log`, `daemon.log` and Mihomo's live connection table found that Google's `daily-cloudcode-pa.googleapis.com` `streamGenerateContent?alt=sse` can stop sending SSE after partial reasoning without `END_STREAM`, while TCP remains `ESTABLISHED`. The closed-source `agy` client lacks an SSE inter-chunk idle-read timeout, so `session/prompt` hangs and Paseo remains `running`. This upstream combination—not a defect originating in this plugin—motivates the optional outer safety net (disabled by default; default 300-second threshold and 3 retries when enabled in plugin settings). The plugin never calls that endpoint directly.

### Plugin settings: SSE stall auto-recovery

Open Settings → Plugins → Better Paseo Antigravity to configure optional upstream SSE stall auto-recovery. Settings are stored per daemon host (`stall-recovery`) and apply immediately to active and new sessions without reloading the plugin.

| Setting | Default | Range | Behavior |
| --- | --- | --- | --- |
| Enable SSE stall auto-recovery | Off (`false`) | On / Off | Disabled by default so long silent thinking turns (such as High or Extra High mode) are never prematurely canceled. Toggling saves immediately. |
| Silence detection timeout (seconds) | `300` | `10–3600` | Shown when recovery is enabled. Counts only eligible silence with no foreground tools, pending approvals, replay, or observed unfinished background jobs. Increase further (for example `450–600`) if Extra High thinking turns stay quiet longer. |
| Maximum continuation retries | `3` | `0–10` | Shown when recovery is enabled. Maximum deduplicated continuations per user round using exponential backoff (`2s -> 4s -> 8s`) while safety gates hold. Set to `0` to auto-cancel without sending a continuation prompt. |

Live-update semantics:

- Enabling recovery mid-turn starts a fresh silence window from the moment it is turned on, rather than counting prior silence retroactively.
- Turning recovery off immediately clears the silence clock and irreversibly invalidates any in-flight cancel or pending backoff continuation; re-enabling cannot resurrect an older continuation plan.
- Lowering the silence timeout keeps the currently accumulated silence window and triggers on the next poll if elapsed silence already meets the new threshold.
- Parameter changes are edited as a draft with explicit Save changes and Reset defaults (`300s / 3`) actions and revision-conflict protection across clients. If the stored settings file is ever invalid, it is preserved without silent overwrite and can be recovered via Reset to defaults.

### Plugin settings: Paseo MCP lazy proxy

agy >= 1.5.26 already lazy-loads client MCP tools through native `call_mcp_tool`, so this proxy is usually unnecessary on those versions. If enabled, it supports double-wrapper unwrapping for approvals, timeline rows and replay, but adds an extra `tool_search` round trip.

An opt-in workaround, off by default, for older versions of `agy acp` loading every session-injected MCP tool eagerly and silently dropping the largest ones once the shared tool budget is exceeded ([antigravity-cli#1530](https://github.com/google-antigravity/antigravity-cli/issues/1530)). Settings are stored per daemon host (`mcp-lazy-proxy`) and are read only when a session is created or reconnected; an open session keeps its tool list.

- Only the `paseo` MCP server that Paseo itself injects is proxied. Other MCP servers pass through unchanged.
- A short, editable list of tools stays listed under their own names (by default eight Paseo orchestration tools; tools from other plugins are never assumed). Every other tool is reached through `tool_search` and `tool_call`.
- Outside Full access, proxied calls require individual approval and are shown as the real `paseo.<tool>` with exactly the arguments that will be forwarded, in the approval card, the timeline and history replay. A `tool_call` approval never offers a lasting option, and an approved call is never redirected to a different tool.
- The proxy runs inside the plugin process, one loopback listener per session with a random secret, and closes with that session. It forwards each call once and never retries.
- Reaching a deferred tool costs an extra `tool_search` round trip. This greatly lowers the risk of dropped tools but cannot rule it out, because the budget is shared with skills, plugins and other MCP servers. Usually leave it off on agy >= 1.5.26.

### Three recovery gates

1. Count silence only with one unresolved prompt, no foreground tools, no approvals, no replay and no user Stop. Live thought/text output restarts the window; sleep/clock jumps rebase it. `run_command` background-task output / `IsDaemon`, `invoke_subagent` and `schedule` create separate background guards, even when the launcher reports completion. SDK-deferred/steered turns are excluded.
2. Use public `session.interrupt` → ACP `session/cancel`, retaining the 5-second cancel fallback. Wait for both delivery and the SDK canceled turn with native `cancelled` response, then apply exponential backoff (`2s -> 4s -> 8s`) before sending a new public `session.prompt` (up to the configured limit per user round, default 3). It directs the model to continue from existing tool outputs and disk state without repeating successful writes, commands or external actions. Exhausting `N/N` (default 3/3) stops cleanly. User Stop, a new message or transport failure invalidates pending continuation immediately.
3. A successful recovery emits three concise `session.notice` cards: cancellation requested, continuation started, and a lightweight resumed-work confirmation once the model produces its first resumed thought, text or tool activity. Normal completion is logged without an extra notice; abandoned recovery and exhausted retries retain abnormal-state notices. Structured diagnostics contain metadata only, never reasoning, tool payloads, credentials or raw stderr.

Internal continuation `session.prompt_result` receipts are consumed after replacement cleanup and turn binding; the SDK's visible timeline and `session.turn` events remain intact. Host-originated receipts are still forwarded.

A completed launcher is not a completed background job. Ordinary non-daemon background commands, `invoke_subagent` and one-shot schedules protect their current turn; after native `end_turn` and normal SDK completion without cancellation/replacement—or after a clean user Stop (`cancelled` with no lingering prompts, foreground tools, approvals or cancel timers)—the next user turn clears those scopes. Live `IsDaemon === true` or nonempty cron schedules keep transport-scoped protection until an explicit same-call numeric exit/terminal update or transport closure. History replay never creates these guards, so old jobs cannot permanently disable fresh-turn recovery. Other abnormal endings do not clear pending turn scopes. Field evidence from `agy 1.5.18` shows ordinary background commands can complete by independent system callback without a same-call numeric exit update. Unreported background work and completely silent long thinking cannot be reliably distinguished from stalls. Anti-duplication instructions are not an exactly-once guarantee. The roughly 120-second quiet diagnostic remains separate and diagnostic-only. Real host/UI validation of the recovery flow remains pending.

## Setup and requirements

- **OS**: macOS, Linux or Windows (Windows cleanup uses a Job Object instead of POSIX process groups).
- **Paseo**: `>=0.17.3`.
- **Antigravity CLI**: Official `agy` `>=1.5.15` installed and signed in on the daemon host (`1.5.16` recommended for its upstream subagent approval/question forwarding fix).
- **Plugin settings (optional)**: Stored per daemon host under Settings → Plugins → Better Paseo Antigravity across three independent settings documents: `usage-quota` (plan-quota usage in Host → Usage → Plan usage via official `agy -p /usage --output-format json`, enabled by default and toggleable live) and `stall-recovery` (SSE stall auto-recovery, disabled by default; configurable silence timeout `10–3600s` default `300s` and max retries `0–10` default `3`). These two settings apply live without reloading the plugin. The third, `mcp-lazy-proxy`, is off by default and configures the editable direct-tool list; its changes apply only to new or reconnected sessions.

Provider status checks verify the `agy` CLI version and perform an ACP handshake within a shared ~95-second cold-start budget. Recognized sign-in failures are reported without printing authorization URLs. Account eligibility and model access are still verified when opening a session.

Full access is an SDK auto-approval mode backed by native default, not native Auto. Ambiguous allow options (including repeated allow_always kinds) fall back to manual approval. Ordinary tool permission replies are not a general free-text answer channel; concurrent tool approvals with the same toolCallId in one native session may collide. On Paseo `>=0.18.2`, supported ACP form elicitations instead use the host's native question cards, including single-select, multi-select and free text. Full access does not auto-answer forms. Pending session-scoped forms block SSE stall recovery until answered; concurrent forms are tracked independently by wire request ID. Older hosts do not gain native question cards from this plugin. The maintainer verified question selection, cancellation and a six-minute pending-question wait with recovery enabled on desktop through the real CLI. Mobile question-card verification remains pending. Steering is available only in SDK-deferred turns, not necessarily while a native background prompt remains open. Explicit command classification metadata is preserved. When ACP omits it, known built-in names are classified as commands and other names as skills, matching Paseo's built-in Antigravity provider so skills remain available in inline `/` completion.

Host/UI dismissal after a restored-approval Stop timeout remains unverified.

Plan-quota reporting is restored in `v0.7.0` following Google's December 1, 2026 Antigravity Terms of Service update explicitly permitting unmodified official CLI headless mode (`agy -p /usage --output-format json`). It appears in Host → Usage → Plan usage by default on a clean install (cached for 5 minutes by Paseo, bounded 18-second timeout with POSIX process-group `SIGTERM` → `SIGKILL` cleanup, zero saved conversations created; API key sign-ins degrade to `no_quota`) and can be toggled in plugin settings (`usage-quota`). Disabling cancels in-flight queries, stops new CLI calls, and omits the source from subsequent discovery (previously cached Paseo reports may persist until refreshed or the 5-minute TTL expires; re-enabling advances the input generation to bypass disabled-state cache entries). Corrupt or unreadable `usage-quota` settings fail closed and never execute `agy -p /usage`. Custom ACP `--app-data-dir` / `--gemini-dir` / `--cli_dir_name` configurations fail safely rather than querying the default account.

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

## Privacy and boundaries

Prompts and tool outputs go to Google's Antigravity backend through the local official `agy` CLI using your existing sign-in. The plugin does not create a separate OAuth flow, account directory, or proxy for model-service traffic. When enabled, the MCP lazy proxy handles Paseo tool discovery and calls through a per-session loopback HTTP listener. It holds upstream session headers in memory to forward requests, never logs or persists those credentials, and does not overwrite `GEMINI_HOME`, `SSH_*`, or `BROWSER`. It does not read private native session SQLite databases or transcripts. Progress notices inserted by older versions remain in timeline history. Account eligibility, rate limits, and network failures cannot be bypassed by the plugin.
