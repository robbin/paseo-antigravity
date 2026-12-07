import { defineTranslations } from "@getpaseo/plugin/client";

export const messages = defineTranslations({
  resources: {
    en: {
      screenTitle: "Settings",
      usageSectionTitle: "Plan quota usage",
      usageEnableLabel: "Show plan quota in Usage",
      usageEnableHint:
        "On by default. Queries quota on demand via the local official agy -p /usage CLI (permitted under Google Antigravity's updated Terms of Service, cached for 5 minutes by Paseo, and leaves no saved conversations). Turning off cancels in-flight queries, stops new calls, and omits the source from future discovery.",
      usageEnabledToast: "Plan quota usage enabled.",
      usageDisabledToast: "Plan quota usage disabled.",
      usageFooterNote:
        "Displayed under Host → Usage → Plan usage. Turning this off immediately cancels in-flight agy -p /usage calls and stops new queries without reloading; previously cached reports in Paseo may persist until refreshed or the 5-minute cache expires. Re-enabling busts disabled-state cache entries on the next discovery.",
      sectionTitle: "SSE stall auto-recovery",
      enableLabel: "Enable SSE stall auto-recovery",
      enableHint:
        "Off by default to avoid interrupting long thinking turns (such as Extra High mode). When enabled, cancels silent upstream streams past the threshold and attempts deduplicated continuation under safety gates.",
      timeoutLabel: "Silence detection timeout (seconds)",
      timeoutHint:
        "Range {{min}}–{{max}} seconds (default {{defaultValue}}). Counts only eligible silence with no foreground tools, approvals, or observed background jobs. Increase further (e.g. 450–600) if Extra High thinking turns stay quiet longer.",
      retriesLabel: "Maximum continuation retries",
      retriesHint:
        "Range {{min}}–{{max}} (default {{defaultValue}}). Permits up to this many deduplicated continuations per user round with exponential backoff while safety gates hold. Set to 0 to auto-cancel without continuing.",
      actionsLabel: "Apply parameters",
      actionsHint:
        "Changes take effect immediately for active and new sessions without reloading the plugin.",
      saveButton: "Save changes",
      savingButton: "Saving…",
      resetParamsButton: "Reset defaults (300s / 3)",
      savedToast: "SSE stall recovery settings saved.",
      resetToast: "Restored default recovery parameters (300s, 3 retries).",
      enabledToast: "SSE stall auto-recovery enabled.",
      disabledToast: "SSE stall auto-recovery disabled.",
      footerNote:
        "Stored on the selected daemon host and applied live. Turning this off immediately stops pending backoff continuations.",
      crashSectionTitle: "ACP process crash auto-recovery",
      crashEnableLabel: "Auto-reconnect after unexpected CLI exit",
      crashEnableHint:
        "Off by default. When enabled, if an active turn is interrupted by an unexpected agy acp process exit (such as exit code 1 or pipe closure), automatically reopens the same native session via session/load and sends a deduplicated continuation prompt. Sign-in, protocol, startup, and user-stopped errors are never retried.",
      crashRetriesLabel: "Maximum reconnect attempts",
      crashRetriesHint:
        "Range {{min}}–{{max}} (default {{defaultValue}}). Permits up to this many automatic reconnects per user round with exponential backoff (2s → 4s → 8s).",
      crashActionsLabel: "Apply parameters",
      crashActionsHint:
        "Changes take effect immediately for active and new sessions without reloading the plugin.",
      crashResetParamsButton: "Reset default (3 attempts)",
      crashSavedToast: "ACP crash recovery settings saved.",
      crashResetToast: "Restored default crash recovery limit (3 attempts).",
      crashEnabledToast: "ACP crash auto-recovery enabled.",
      crashDisabledToast: "ACP crash auto-recovery disabled.",
      crashFooterNote:
        "Stored on the selected daemon host and applied live. Original user prompts are never resent; turning this off immediately cancels pending backoff reconnects.",
      loadErrorTitle: "Failed to load settings",
      invalidTitle: "Saved settings are invalid",
      invalidHint:
        "The stored settings file did not match the expected schema and was preserved. Reset to defaults to recover.",
      reloadSavedLabel: "Reload settings",
      reloadSavedHint: "Re-read the latest settings from the daemon host.",
      reloadButton: "Reload",
      resetDefaultsButton: "Reset to defaults",
      resetDefaultsToast: "Settings reset to defaults.",
      saveErrorTitle: "Could not save settings",
      resetErrorTitle: "Could not reset settings",
      errRequired: "Enter a whole number.",
      errInteger: "Must be a whole number without decimals.",
      errRange: "Must be between {{min}} and {{max}}.",
      mcpSectionTitle: "Paseo MCP lazy proxy",
      mcpEnableLabel: "Proxy the injected Paseo MCP tools",
      mcpEnableHint:
        "Off by default. A workaround for agy acp loading every session-injected MCP tool eagerly and silently dropping the largest ones once the shared tool budget is exceeded (antigravity-cli issue #1530). When on, only the tools named below stay listed directly; every other Paseo tool is reached through tool_search and tool_call. This greatly lowers the risk of dropped tools but cannot rule it out, because the budget is shared with skills, plugins and other MCP servers.",
      mcpDirectLabel: "Directly listed tools",
      mcpDirectHint:
        "Tool names separated by commas or spaces, up to {{max}}. Names a session does not have are skipped, and names that do not fit the direct size budget are deferred. Tools contributed by other plugins are never assumed: add them here to list them directly.",
      mcpActionsLabel: "Apply tool list",
      mcpActionsHint:
        "Takes effect for sessions created or reconnected afterwards. A session that is already open keeps its tool list.",
      mcpResetButton: "Reset to default tools",
      mcpSavedToast: "Direct tool list saved.",
      mcpResetToast: "Restored the default direct tools.",
      mcpEnabledToast: "Paseo MCP lazy proxy enabled for new sessions.",
      mcpDisabledToast: "Paseo MCP lazy proxy disabled for new sessions.",
      mcpFooterNote:
        "Stored on the selected daemon host. Only the Paseo MCP server that Paseo itself injects is proxied; other MCP servers pass through unchanged. Every proxied call is still approved one at a time and shown with its real tool name and arguments, and a call through tool_call never offers a lasting approval. Reaching a deferred tool costs an extra tool_search round trip. Turn this off once the upstream issue is fixed.",
      mcpErrName: "\"{{name}}\" is not a valid tool name. Use letters, digits, underscores, dots and hyphens, up to 128 characters.",
      mcpErrCount: "At most {{max}} tools can be listed directly.",
    },
    "zh-CN": {
      screenTitle: "设置",
      usageSectionTitle: "套餐用量",
      usageEnableLabel: "在“使用情况”中显示套餐用量",
      usageEnableHint:
        "默认开启。按需调用本机官方 agy -p /usage 查询配额（符合 Google Antigravity 最新服务条款，Paseo 自带 5 分钟缓存，不会产生会话记录）。关闭后立即取消在途查询、停止新调用，并从后续发现结果中移除。",
      usageEnabledToast: "已开启套餐用量查询。",
      usageDisabledToast: "已关闭套餐用量查询。",
      usageFooterNote:
        "展示位置在「主机 → 使用情况 → 套餐用量」。关闭后立即取消在途调用并停止新的 agy -p /usage 查询，无需重载插件；Paseo 已缓存的旧报告可能在手动刷新或 5 分钟缓存过期前短暂保留。重新开启会在下次发现时自动绕过关闭期间的缓存。",
      sectionTitle: "SSE 静默自动恢复",
      enableLabel: "开启 SSE 静默自动恢复",
      enableHint:
        "默认关闭，避免误中断 Extra High 等长时间深度思考的任务。开启后，满足安全门禁且连续静默超过检测时间时，将自动中断并尝试防重续接。",
      timeoutLabel: "静默检测时间（秒）",
      timeoutHint:
        "范围 {{min}}–{{max}} 秒（默认 {{defaultValue}} 秒）。仅累计无前台工具、无待审批、无已识别后台任务时的静默时间；如 Extra High 深度思考静默更久，可继续调大（如 450–600 秒）。",
      retriesLabel: "最大续接重试次数",
      retriesHint:
        "范围 {{min}}–{{max}} 次（默认 {{defaultValue}} 次）。满足安全门禁时，每条用户消息最多按指数退避自动续接该次数；设为 0 表示仅自动中断、不自动续接。",
      actionsLabel: "应用参数",
      actionsHint: "保存后立即对当前与新建会话生效，无需重载插件。",
      saveButton: "保存更改",
      savingButton: "保存中…",
      resetParamsButton: "恢复默认参数（300 秒 / 3 次）",
      savedToast: "SSE 静默恢复设置已保存。",
      resetToast: "已恢复默认参数（300 秒、重试 3 次）。",
      enabledToast: "已开启 SSE 静默自动恢复。",
      disabledToast: "已关闭 SSE 静默自动恢复。",
      footerNote:
        "配置保存在当前守护进程主机并实时生效；关闭开关后会立即取消等待退避中的自动续接。",
      crashSectionTitle: "ACP 进程意外退出自动恢复",
      crashEnableLabel: "CLI 异常退出后自动重连并续接",
      crashEnableHint:
        "默认关闭。开启后，当活跃轮次因 agy acp 子进程意外退出（如 exit code 1 或管道异常关闭）中断时，自动通过 session/load 重新加载同一会话并发送防重续接指令。登录鉴权、协议解析、启动期失败及用户主动停止不会触发自动重连。",
      crashRetriesLabel: "最大自动重连次数",
      crashRetriesHint:
        "范围 {{min}}–{{max}} 次（默认 {{defaultValue}} 次）。每条用户消息按指数退避（2 秒 → 4 秒 → 8 秒）最多自动重连该次数。",
      crashActionsLabel: "应用参数",
      crashActionsHint: "保存后立即对当前与新建会话生效，无需重载插件。",
      crashResetParamsButton: "恢复默认参数（3 次）",
      crashSavedToast: "ACP 进程崩溃恢复设置已保存。",
      crashResetToast: "已恢复默认自动重连次数（3 次）。",
      crashEnabledToast: "已开启 ACP 进程意外退出自动恢复。",
      crashDisabledToast: "已关闭 ACP 进程意外退出自动恢复。",
      crashFooterNote:
        "配置保存在当前守护进程主机并实时生效。绝不盲目重发原始用户消息；关闭开关后会立即取消等待退避中的自动重连。",
      loadErrorTitle: "加载设置失败",
      invalidTitle: "已保存的设置无效",
      invalidHint:
        "磁盘上的设置文件不符合当前格式，原文件已保留。可点击恢复默认设置以修复。",
      reloadSavedLabel: "重新加载设置",
      reloadSavedHint: "从守护进程主机重新读取最新设置。",
      reloadButton: "重新加载",
      resetDefaultsButton: "恢复默认设置",
      resetDefaultsToast: "已恢复默认设置。",
      saveErrorTitle: "保存设置失败",
      resetErrorTitle: "恢复默认设置失败",
      errRequired: "请输入整数。",
      errInteger: "请输入不含小数的整数。",
      errRange: "请输入 {{min}} 到 {{max}} 之间的整数。",
      mcpSectionTitle: "Paseo MCP 延迟代理",
      mcpEnableLabel: "代理注入的 Paseo MCP 工具",
      mcpEnableHint:
        "默认关闭。用于缓解 agy acp 把会话注入的 MCP 工具全部即时加载、超出共享工具预算后静默丢弃体积最大工具的问题（antigravity-cli issue #1530）。开启后只有下方名单里的工具保持直接列出，其余 Paseo 工具通过 tool_search 和 tool_call 访问。这能显著降低工具被丢弃的风险，但无法保证完全避免，因为预算与技能、插件及其他 MCP 服务器共享。",
      mcpDirectLabel: "直接列出的工具",
      mcpDirectHint:
        "工具名用逗号或空格分隔，最多 {{max}} 个。会话里不存在的名字会被跳过，超出直出体积预算的会转为延迟访问。其他插件贡献的工具不会被默认列入，需要直接列出时请自行添加到这里。",
      mcpActionsLabel: "应用工具名单",
      mcpActionsHint: "对之后新建或重新连接的会话生效；已打开的会话保持原有工具清单。",
      mcpResetButton: "恢复默认工具",
      mcpSavedToast: "直出工具名单已保存。",
      mcpResetToast: "已恢复默认的直出工具。",
      mcpEnabledToast: "已开启 Paseo MCP 延迟代理，对新会话生效。",
      mcpDisabledToast: "已关闭 Paseo MCP 延迟代理，对新会话生效。",
      mcpFooterNote:
        "配置保存在当前守护进程主机。只代理 Paseo 自己注入的 Paseo MCP 服务器，其他 MCP 服务器原样透传。每次经代理的调用仍会逐次审批，并显示真实的工具名和参数；经 tool_call 的调用不提供长期授权选项。访问延迟工具会多一次 tool_search 往返。上游问题修复后请关闭此项。",
      mcpErrName: "“{{name}}”不是有效的工具名，只能使用字母、数字、下划线、点和连字符，最多 128 个字符。",
      mcpErrCount: "最多只能直接列出 {{max}} 个工具。",
    },
  },
});
