# Better Paseo Antigravity

Paseo 内置 Antigravity ACP Provider 的稳定性与健壮性增强版。插件同样基于 Paseo 官方 ACP SDK 包装本机已登录的官方 `agy acp`，不堆砌花哨功能、不魔改协议、不碰私有数据库，专注于加固传输层、进程生命周期与状态管理，解决内置 ACP Provider 在长会话中容易出现的各类 Bug。

## 与内置 Antigravity ACP Provider 的对比

两者底层都调用官方 `agy acp` 并复用 Paseo 官方 ACP SDK，模型选择、思考档位、斜杠命令、技能、工具审批与会话恢复机制保持一致。核心区别在于：Better Paseo Antigravity 针对内置 ACP Provider 在真实长会话中常见的主动停止无响应、进程残留、报错被吞、历史回放截断、休眠误超时与工具状态错乱等问题做了系统性加固。

| 内置 Antigravity ACP Provider 常见问题 | Better Paseo Antigravity 的增强处理 |
| --- | --- |
| TCP 未断但上游 SSE 静默停吐 | 可选 SSE 静默自动恢复（默认关闭，避免误中断 Extra High 等长时间深度思考任务）。可在 Settings → Plugins → Better Paseo Antigravity 中开启并自定义静默检测时间（`10–3600` 秒，默认 `300` 秒）和最大续接重试次数（`0–10` 次，默认 `3` 次），在满足安全门禁时按 `2s -> 4s -> 8s` 退避续接；前台工具、审批、回放及已识别的后台挂起任务均阻止触发。 |
| 点击停止无响应或残留孤儿进程 | 显式停止请求的投递独立于阻塞的写队列并设有超时兜底；仅针对当时在途的请求、前景工具与待审批请求（包括没有活跃轮次的恢复态审批）分别设置 5 秒兜底时限，后续新请求不会继承旧超时；关闭时先执行有界的优雅 ACP 关闭，再清理独立 POSIX 进程组（Windows 上改用 Job Object）。 |
| 异常断连后只剩笼统报错 | 关闭流之前记录底层传输、看门狗故障原因及退出码或信号，保留真实根因诊断，不被笼统的 SDK 错误掩盖。 |
| 大历史会话恢复截断或乱序 | 以 `agy >= 1.5.15` 原生 `session/load` 响应为结束边界，完整保留分片 UTF-8 解码、消息顺序与背压处理，不再等待输出流静默；恢复后的实时更新无需再发新 prompt 即可显示。 |
| 主机休眠唤醒后触发误超时 | 识别系统休眠与时钟跳变（超过 5 秒），自动重算休眠前任务基准（包含休眠前最后一个计时周期内启动的任务），同时保留唤醒后新任务的正常超时。 |
| 前景轮次结束误清后台工具 | 前台工具行跟踪仍仅按显式工具结束事件回收；独立的恢复门禁区分普通单轮异步任务与 live 常驻 daemon／周期任务，避免混淆两者生命周期。 |
| 状态检查不校验真实版本或报错含糊 | 状态检查在共享的约 95 秒冷启动预算内校验 `agy` 版本（`>=1.5.15`）并执行真实 ACP 握手，遇到已知登录失败时返回清晰诊断且不输出授权 URL。 |

## 工作方式

新建 Agent 时选择 Better Paseo Antigravity 即可使用。不会自动迁移由 Paseo 内置 Antigravity Provider 创建的既有会话。模型选择、思考档位、斜杠命令、技能、工具审批与会话恢复均继续基于 Paseo ACP SDK 工作。Full access 模式为可选模式，默认不开启。插件绝不盲目重发原始用户 prompt；仅在静默恢复门禁全部满足时，发送一条独立、可见的防重续接提示。断连、用户 Stop 和错误不会触发自动重试。

MCP 调用在名称无歧义时标明服务器和工具；原生 `call_mcp_tool` 包装调用显示实际工具参数，不再误作 shell 卡片。Paseo 0.20.3 及以上会将身份信息传递到时间线和审批，旧版宿主保持原有审批行为。此调整仅影响展示，不改变工具执行或授权策略。

### 为什么需要 SSE 静默恢复

现场通过 `acp-server-*.log`、`daemon.log` 及 Mihomo 实时连接表确认：TCP 保持 `ESTABLISHED` 时，Google 服务端 `daily-cloudcode-pa.googleapis.com` 的 `streamGenerateContent?alt=sse` 偶尔在输出部分思考后静默停吐，不继续输出，也不发送 `END_STREAM`；闭源 `agy` 客户端又缺少 SSE 块间空闲读超时，导致 `session/prompt` 永久挂起，Paseo 一直显示 `running`。这是 Google 服务端 SSE 停吐与 `agy` 缺少流式读超时共同造成的上游缺陷，不是本插件自身引起的 Bug。插件在外层提供可选的安全恢复兜底（默认关闭；在插件设置页开启后默认 300 秒、最多重试 3 次），不直接调用该端点，也不绕过官方 ACP。

### 插件设置：SSE 静默自动恢复

在 Settings → Plugins → Better Paseo Antigravity 中可以按需配置上游 SSE 静默自动恢复。配置按守护进程主机（host-scoped，ID 为 `stall-recovery`）持久化，保存后立即对当前活跃会话与新建会话生效，无需重载插件。

| 设置项 | 默认值 | 可配置范围 | 说明 |
| --- | --- | --- | --- |
| 开启 SSE 静默自动恢复 | 关闭（`false`） | 开启 / 关闭 | 默认关闭，避免误中断 High 或 Extra High 等长时间深度思考任务。切换开关即刻保存生效。 |
| 静默检测时间（秒） | `300` | `10–3600` | 开启开关后显示。仅累计无前台工具、无待审批、非回放且无已识别未完成后台任务时的连续静默时间；如果 Extra High 深度思考静默更久，可继续调大（如 `450–600` 秒）。 |
| 最大续接重试次数 | `3` | `0–10` | 开启开关后显示。满足安全门禁时，每条用户消息按指数退避（`2s -> 4s -> 8s`）最多自动续接该次数；设为 `0` 表示仅自动中断、不自动续接。 |

实时生效与边界行为：

- 在任务进行中途开启开关，会从开启时刻重新计满一个完整检测窗口，不会把开关关闭期间的静默计入而瞬间误杀。
- 关闭开关会立即清空静默计时，并不可逆作废正在退避等待或取消飞行中的待续接计划；随后重新开启不会复活旧的续接计划。
- 调低静默检测时间会保留当前已累计的静默时长，若已达到新阈值，将在下次轮询时触发。
- 参数输入采用草稿校验与显式“保存更改”／“恢复默认参数（300 秒 / 3 次）”操作，支持跨客户端 revision 冲突检测与重新加载；若磁盘配置文件损坏，原文件会被保留并在设置页提供一键恢复默认设置。

### 插件设置：Paseo MCP 延迟代理

agy >= 1.5.26 已默认通过原生 `call_mcp_tool` 延迟加载客户端 MCP 工具，使用这些版本通常无需开启本代理。若开启，审批、时间线与回放已兼容双层解包，但会多一次 `tool_search` 往返。

默认关闭的可选兼容层，用于缓解旧版 `agy acp` 把会话注入的 MCP 工具全部即时加载、超出共享工具预算后静默丢弃体积最大工具的问题（[antigravity-cli#1530](https://github.com/google-antigravity/antigravity-cli/issues/1530)）。配置按守护进程主机（ID 为 `mcp-lazy-proxy`）持久化，只在新建或重新连接会话时读取；已打开的会话保持原有工具清单。

- 只代理 Paseo 自己注入的 `paseo` MCP 服务器，其他 MCP 服务器原样透传。
- 一份可编辑的短名单里的工具保持原名直接列出（默认是八个 Paseo 编排工具，不预设任何其他插件贡献的工具），其余工具通过 `tool_search` 和 `tool_call` 访问。
- Full access 之外，经代理的调用仍然逐次审批；审批卡片、时间线和历史回放里都显示真实的 `paseo.<tool>`，参数与实际转发的完全一致；`tool_call` 的审批不提供长期授权选项，已批准的调用也不会被转到另一个工具执行。
- 代理运行在插件进程内，每个会话一个带随机密钥的本机回环监听，随该会话关闭；每次调用只转发一次，不重试。
- 访问延迟工具会多一次 `tool_search` 往返。它能显著降低工具被丢弃的风险，但无法保证完全避免，因为预算与技能、插件及其他 MCP 服务器共享。使用 agy >= 1.5.26 通常保持关闭即可。

### 三道安全门禁

1. 仅在活跃轮次恰好有一个未返回 prompt、无前台工具、无待审批、非回放且用户未 Stop 时累计静默时间。持续 thought/text 输出重置窗口；休眠与时钟跳变重算基准。`run_command` 的后台运行提示／`IsDaemon`、`invoke_subagent`、`schedule` 会建立独立后台保护，即使启动工具已显示完成也不会解除。SDK deferred／steer 轮次不自动恢复。
2. 通过公开 `session.interrupt` 让 SDK 发送 ACP `session/cancel`，保留原有 5 秒取消兜底。等待取消投递完成、SDK `canceled` 且原生返回 `cancelled` 后，按指数退避（默认 `2s -> 4s -> 8s`）通过公开 `session.prompt` 发起防重续接，满足安全门禁时每条用户消息最多续接至配置上限（默认 3 次），要求基于已有工具输出及磁盘状态继续，禁止重复已成功的写入、命令或外部动作。用满上限或遇到用户 Stop、新消息、transport 异常均立即停止或使待续接计划失效。每条新用户消息独立获得新的重试额度。
3. 成功恢复发三条克制的 `session.notice`：发起中断、开始续接，以及首次观测到模型恢复思考／正文／工具活动时的一条轻量“已恢复执行”确认提示；正常完成只写后台日志，不额外刷通知。放弃恢复和用满上限停止等异常终态仍有提示。结构化诊断只记录标量元数据，不记录正文、思考、工具 payload、凭据或原始 stderr。

内部续接的 `session.prompt_result` 在清理 replacements、绑定轮次后由插件消费；宿主提交消息的回执、续接轮的 `session.turn` 与可见 `timeline.item` 正常透传。

启动工具完成不等于后台任务结束。普通非 daemon 后台命令、`invoke_subagent`、一次性 schedule 在本轮内保护；在原生 `end_turn` 且 SDK 正常完成（无取消／替换），或干净的用户 Stop 取消（原生 `cancelled` 且无残留 prompt、前台工具、待审批与取消计时）后，会在下一条用户消息开始的新轮次清理。live 启动的 `IsDaemon === true` 或带非空 `CronExpression` 的周期 schedule，跨轮保护至同调用明确数字退出码终态或 transport 关闭。历史回放不建立后台保护，旧记录不再永久屏蔽新轮次恢复；其他异常收尾不清空单轮挂起保护。`agy 1.5.18` 现场证据表明，普通后台命令可以经独立系统回调完成，而没有同调用数字退出码更新。ACP 未报告的后台工作、完全静默的长思考无法被可靠区分；防重提示也不是动作恰好执行一次的保证。约 120 秒的 quiet 日志仍是独立的只诊断机制。恢复流程的真实宿主／移动端 UI 验收尚待进行。

## 环境与要求

- 系统：macOS、Linux 或 Windows（Windows 上用 Job Object 代替 POSIX 进程组清理）。
- Paseo：`>=0.17.3`。
- Antigravity CLI：守护进程所在主机已安装并登录官方 `agy` 1.5.15 及以上版本（建议使用 1.5.16，以获得官方对子代理审批与提问转发的修复）。
- 插件设置（可选）：按守护进程主机保存于 Settings → Plugins → Better Paseo Antigravity，包含三份独立配置：`usage-quota`（默认开启，在「主机 → 使用情况 → 套餐用量」中按需通过官方 `agy -p /usage --output-format json` 展示配额，可实时关闭）与 `stall-recovery`（SSE 静默自动恢复，默认关闭，开启后可配置静默检测时间 `10–3600` 秒默认 `300` 秒、最大续接重试次数 `0–10` 次默认 `3` 次，`0` 表示仅自动中断不续接）。上述两份配置修改实时生效，无需重载插件。第三份 `mcp-lazy-proxy` 为默认关闭的 MCP 延迟代理及其可编辑直出名单，仅对新建或重新连接的会话生效。

Provider 状态检查会在共享的约 95 秒冷启动预算内校验 `agy` CLI 版本并完成 ACP 握手，遇到已知登录失败时会返回诊断信息且不输出授权 URL。账号资格与模型权限仍在实际打开会话时校验。

权限选项通过 Paseo ACP SDK 处理。Full access 是绑定原生 default 的 SDK 自动批准模式，不等同于原生 Auto；存在歧义的允许选项（包括重复的 allow_always 类型）会回退人工审批。普通工具审批响应不是通用的自由文本回答通道；同一原生会话内同时挂起的工具审批若使用相同 toolCallId，可能发生冲突。Paseo `>=0.18.2` 会通过宿主 ACP SDK 将支持的表单请求转换为原生问答卡片，支持单选、多选和自由文本，Full access 也不会自动回答。插件按线级请求 ID 独立跟踪并发问答，等待回答期间阻止 SSE 静默恢复误触发；旧版宿主不会因本补丁获得问答卡片。维护者已通过真实 CLI 完成桌面端选择、取消及开启恢复后等待回答六分钟的验收；手机端问答卡片尚未验收。steer 仅支持 SDK 已进入 deferred 的轮次，原生后台 prompt 尚未返回时不保证可用。保留显式命令分类元数据；ACP 未提供分类时，已知内置名称归为命令，其他名称归为技能，与 Paseo 内置 Antigravity provider 保持一致，使技能可用于文本中间的 `/` 补全。

恢复态审批停止超时后的真实 UI 卡片收尾尚未验证。

Google 于 2026 年 12 月 1 日更新 Antigravity 服务条款，明确允许通过受支持接口运行未修改的官方 harness 及 CLI headless mode（`agy -p`），且合规处理仅限 Antigravity 访问而不波及 Google 主账号。自 `v0.7.0` 起，插件恢复「主机 → 使用情况 → 套餐用量」中的配额展示（首次正常安装默认开启，按需执行 `agy -p /usage --output-format json`，复用 Paseo 5 分钟缓存，18 秒超时配合 POSIX 进程组 `SIGTERM` → `SIGKILL` 强杀兜底，不产生会话记录；API Key 登录态降级为无订阅配额提示），并可在插件设置页的 `usage-quota` 开关中随时切换。关闭开关会立即取消在途查询、丢弃迟到结果、停止新调用并从后续发现结果中移除（Paseo 已缓存的旧报告可能在手动刷新或 5 分钟缓存过期前短暂保留；重新开启会递增输入代次，下次发现直接绕过关闭期缓存）。若 `usage-quota` 配置文件损坏或无法读取，插件会 fail-closed 禁止查询，绝不擅自运行 `agy -p /usage`。遇到自定义 `--app-data-dir`／`--gemini-dir`／`--cli_dir_name` 时返回安全错误，绝不静默查询默认账号。

## 可选分身 Provider

在 `agents.providers` 中按需添加 `better-paseo-antigravity-<名称>`，无需预留槽位或连续编号。名称以小写英文字母或数字开头，后续可用小写英文字母、数字和连字符。用 `label` 设置中文等显示名称。保留主 Provider `better-paseo-antigravity`，不要给其他插件使用此前缀。

插件启动或重载时会在本机读取并解析 `$PASEO_HOME/config.json`（默认 `~/.paseo/config.json`），只按 Provider ID、`enabled` 和 `extends` 判断注册范围。此步骤不会保存、记录或发送配置内容；启动命令和环境仍由 Paseo 解析。文件缺失、无法读取或 JSON 无效时，插件只注册主 Provider。

将以下条目合并到现有配置，替换为自己的绝对路径：

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-work": {
        "label": "Antigravity · 共享大脑",
        "command": ["/absolute/path/to/agy-wrapper", "acp", "--disable-telemetry"],
        "env": {
          "ANTIGRAVITY_HOME": "/absolute/path/to/secondary-profile"
        }
      },
      "better-paseo-antigravity-research": {
        "label": "Antigravity · 研究助手",
        "command": ["/absolute/path/to/wanda", "-p", "research", "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"]
      }
    }
  }
}
```

不要设置 `extends`，插件会忽略带有该字段或 `enabled: false` 的条目。`extends: "acp"` 会改走通用 ACP，无法使用本插件的加固。`command` 完整替换启动命令，`env` 提供账号或包装器配置。保存后依次执行 `paseo reload` 和 `paseo plugin reload better-paseo-antigravity`（使用实际安装 ID）。增删或改名都需要重载插件；改名会产生新的 Provider 身份。请先结束进行中的会话。

自定义 Provider 复用主 Provider 的稳定性加固，共享同一套宿主级 `stall-recovery`、`mcp-lazy-proxy` 和 `usage-quota` 设置，不增加设置页面。目录缓存按 Provider ID 隔离；未知包装器仍采用逐目标发现。分身 ID 本身不隔离登录态，独立账号需由包装器／环境配置实现。包装器与代理可接触会话数据和启动环境，只应使用可信实现。

包装器须保留官方 CLI 契约：启动参数包含 `acp`；版本探测会将 `acp` 及后续参数替换为 `--version`，须报告底层 `agy >=1.5.15` 的版本；套餐用量查询则替换为 `-p /usage --output-format json`。两者均保留 `acp` 之前的前缀参数，ACP 标准输出不得混入日志。每个 Provider 都有自己的用量源和启动配置缓存。全局发现只查询主 Provider；自定义 Provider 在 Paseo 提供会话启动信息时查询，缺少信息时不回退到默认账号。同一登录态在不同 Provider 下可能分别显示和查询。自定义 ACP 数据目录防护对每个入口都生效。若包装器不支持用量查询，可用共享开关关闭全部入口的查询。

## 隐私与边界

Prompt 与工具输出会通过本机官方 `agy` CLI 使用你现有的登录态发送至 Google Antigravity 服务端。插件不会创建单独的 OAuth 流程、账号目录或模型服务流量代理。开启 MCP 延迟代理后，Paseo 工具发现与调用经过每会话独立的本机回环 HTTP 监听；上游会话 header 仅在内存中用于转发，不记录或持久化其中的凭据，也不会覆盖 `GEMINI_HOME`、`SSH_*` 或 `BROWSER`。插件不读取私有的原生会话 SQLite 数据库或原始记录。旧版本已写入时间线的进度提示仍会作为历史记录保留。账号资格、速率限制与网络故障无法由插件绕过。
