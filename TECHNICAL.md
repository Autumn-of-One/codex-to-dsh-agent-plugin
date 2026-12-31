# Codex to DSH Agent Plugin 技术文档

[返回首页](./README.md) · [安装指南](./INSTALL.md) · [工具参考](#工具参考) · [配置与运行机制](#配置与运行机制) · [常见问题](#常见问题)

## 工具参考

当前 MCP 服务的 `tools/list` 返回 27 个工具（0.4.0）。Codex 的现行委派规则见[默认委派与旧事项兼容](#默认委派与旧事项兼容)；`dsh_delegate` 及相关事项工具只保留旧事项兼容，历史账本说明见 [事项 Agent 兼容说明](./TOPIC-AGENTS.md)。

三个名称各有用途。克隆仓库时使用 `codex-to-dsh-agent-plugin`，DSH 通过 `@local/dsh-agent-plugin` 加载插件，Codex 通过 `dsh_agent` 调用 MCP 服务。升级时保留后两个标识即可。

表中带 `?` 的参数可省略。路径使用绝对路径，时间单位为秒。

| MCP 工具 | 参数 | 用途 |
| --- | --- | --- |
| `dsh_resume` | `root` | 返回规则、现场、`delegation` 及 `team` 接管档案，并更新该项目的 `team.takenOverAt`；不派发、不确认 |
| `dsh_status` | `root`, `requestIds?`, `since?`, `includeHistory?`, `detail?` | 0.4.0：默认精简。`requestIds` 为 1～100 个请求 ID，`since` 传上次响应的 `cursor`，以同一查询取增量；返回改变的数组行及 `removed`，无变更返回 `unchanged: true`，最多保留 128 个快照。旧调度者终态只计 `historicalEvents`，`includeHistory` 或点名 ID 可查；`detail: true` 仅用于明确的历史/质量复盘 |
| `dsh_health` | 无 | 全局连接、监听及回执计数；不代表本项目分工 |
| `dsh_list_sessions` | 无 | 返回会话列表与 `running` 状态；按实际绝对 `cwd` 核对项目，先找主会话 |
| `dsh_read_session` | `sessionId`, `limit?`, `beforeSeq?` | 每页 1～100 条事件，默认 20 条，按序号向前翻页 |
| `dsh_list_models` | 无 | 列出模型及可用思考等级，查询失败的条目见 `unavailable` |
| `dsh_get_session_config` | `sessionId` | 查看 `selected` 当前选择及 `lastRequest` 最近实际请求 |
| `dsh_set_session_config` | `sessionId`, `provider`, `model`, `reasoningEffort` | 只设置指定空闲会话 |
| `dsh_topics` | `root` | 旧事项兼容：查看项目历史责任、已有归属及待处理请求；不用于 Codex 新任务路由 |
| `dsh_delegate` | `provider`, `model`, `reasoningEffort`, `root`, `requestId`, `jobs`, `edit?` | 旧事项兼容：Codex 新派发被拒绝；其他客户端可继续旧流程 |
| `dsh_trial_status` | `root`, `requestId` | 旧事项兼容：查询历史请求状态、写入、备份和当前文件，供核对及中断恢复 |
| `dsh_trial_review` | `root`, `requestId`, `reviewed` | 旧事项兼容：核对后用 `reviewed: true` 标记审阅，不重放任务 |
| `dsh_send_task` | `provider`, `model`, `reasoningEffort`, `sessionId`, `task`, `parentId?`, `writeScope?`, `backupDir?`, `duty?`, `readOnlyRoot?`, `timeoutSec?`, `background?` | 默认派发入口：向核实过的项目主会话交小任务，或唤醒复用休眠子代理；核对范围、模型和验收后分别等待 |
| `dsh_dispatch_batch` | `tasks` | 0.3.0：每项沿用 `dsh_send_task` 的参数，自动并行后台派发；逐项返回 `results`、`retrySafe`、`unknown`，不重复派发已送达或送达不明的任务 |
| `dsh_respond` | `sessionId`, `eventId`, `answers?`, `decision?` | 回答原生提问、处理单次授权或交回桌面 |
| `dsh_create_test_session` | `provider`, `model`, `reasoningEffort`, `cwd`, `task`, `newMainRequested?`, `title?`, `writeScope?`, `backupDir?`, `duty?`, `readOnlyRoot?`, `timeoutSec?`, `background?` | 默认仅项目主会话缺失、已归档或已被手动接管时创建并携首份任务；不得另发一次 |
| `dsh_watch_session` | `sessionId` | 持续监听当前未完成回合和后续回合 |
| `dsh_wait_event` | `sessionId?`, `requestId?`, `timeoutSec?` | 等待匹配的未确认最终回执或监管事件，建议指定请求或会话 |
| `dsh_wait_any` | `requestIds`, `timeoutSec?` | 等待任一给定请求，至多 100 个；未传 `timeoutSec` 默认 120 秒，正常建议 60–180 秒短等待。超时后以原 ID 续等，不重发；已送达但 `unverified` 时保留结果供核查 |
| `dsh_get_events` | `sessionId?`, `requestId?` | 列出当前待答请求、未确认的最终回执及 `status: 'supervision'` 监管事件 |
| `dsh_ack_event` | `eventId`, `quality?` | 仅确认已审阅的最终回执并从待确认列表移除；不能用于监管事件。可选 `quality: { outcome, reason?, attempt? }`；`outcome` 为 `accepted`、`rework`、`takeover`、`assisted`、`superseded`、`cancelled`，只统计已反馈的结果。基础通过率分母为 `accepted+rework+takeover`，按任务类型及等级交叉汇总（如 `byTaskType.write.byEffort`） |
| `dsh_review_progress` | `eventId`, `action`, `instruction?` | 仅处理当前 `status: 'supervision'` 事件；`action` 为 `progress`/`correct`/`continue`。`correct` 可带 `instruction`（最多 2000 字符，仅 `correct` 可用），经原生下一步注入并保留原授权，状态为 `queued`/`received`/`expired`；不带时仅记录纠偏。成功后仅返回 `ok`、`requestId`、`supervision` |
| `dsh_list_watches` | 无 | 查看在途监听、监管状态及读取错误 |
| `dsh_unwatch_session` | `sessionId`, `requestId?` | 省略请求 ID 时停止该会话的持续监听，指定时移除对应任务监听 |
| `dsh_list_agents` | `parentId` | 以候选主会话 ID 核实归属、可复用直接子代理及并发余量 |
| `dsh_create_agent` | `provider`, `model`, `reasoningEffort`, `parentId`, `name`, `task`, `title?`, `writeScope?`, `backupDir?`, `duty?`, `replaces?`, `readOnlyRoot?`, `timeoutSec?`, `background?` | 缺少合适可复用子代理时，由 Codex 直接新建可续接子代理并派任务；`replaces` 仅新建时传旧子 ID，只记录关联 |
| `dsh_stop_agent` | `sessionId`, `requestId` | 仅在复核确有必要时停止匹配的 Codex 在途请求；之后仍需等待最终回执并确认容量释放。已结束的请求返回 `already_completed`，应保留原请求并核对终态结果，不得重发 |

### 默认委派与旧事项兼容

- **分工与边界。** 获用户授权后，授权范围内所有 DSH 能做的实现、修复、测试、文档和独立审查（含后续工作）必须委派。Codex 负责规划、派发接口、备份授权、协调、集成、本机必要操作和独立验收；不得以禁止 PowerShell 为由接管可拆分的编码。先列清可委派分工与依赖：独立且无写入冲突的任务同时后台派发，主会话忙时也核对并使用可用子代理，满额分批，有依赖或写冲突才串行。Codex 只做不可委派部分，并在交付中交代自做原因。派发须附简洁简报、文件边界和验收标准；数据在本地处理并脱敏，只提供最小必要样例，不粘贴凭据或无关私有数据。对正在接收 Codex 任务的主会话和子 Agent，`lib/monitor.js` 在工具执行前拦截二次转派、向其他代理发消息及等待其他代理的派发类工具。普通未委派会话和仅被监听的会话不受此限制。
- **项目路由。** 每个项目按实际绝对工作目录核实：先调用 `dsh_list_sessions`，再把候选主会话 ID 作为 `parentId` 调用 `dsh_list_agents`，核对归属、子代理和并发余量。跨 Codex 对话复用同一主会话；小任务直接调用 `dsh_send_task` 交给主会话。主会话忙时仅同一任务等待原请求；其他独立无冲突任务必须并行使用可用子代理，满额分批，不得重复新建；只有主会话缺失、已归档或已被手动接管，才调用 `dsh_create_test_session` 新建并在本次调用携带首份任务。子代理由 Codex 用 `dsh_list_agents`、`dsh_create_agent`、`dsh_send_task` 独立调度和复用。需要并行时先检查可用子代理；主会话忙仍可使用空闲子代理，名额已满则分批。
- **服务端校验。** 新版 MCP 服务要求 DSH 插件报告 `projectMain` 能力。创建时按实际目录核对已有项目主会话；复用和创建均根据当前回合归属证据、归档及手动接管状态判定，不依据标题。`dsh_send_task` 复用非项目主会话、已归档或已被手动接管的会话会返回 `rejected`；`dsh_create_test_session` 发现已有可核实的项目主会话时返回 `rejected` 和现有 `sessionId`，不再创建或派发；同目录并发创建也会被拒绝。仅当用户明确要求在同一目录另开主会话时，才可传 `newMainRequested: true`。忙碌、超时或重试均不适用。
- **模型与流校验。** 每个新对话首次派发前先调用 `dsh_list_models`；模型以用户本次明确选择优先，同一对话沿用用户已选，新会话仅在有明确用户证据且项目目录、实时团队核实一致时沿用。0.3.0 用 `team.inheritableModel` 表达该证据（来源于 `modelChoice`）：`modelSource: 'user'` 表示用户明确选择，`inherited` 表示沿用而来，继承不会改写用户选择；旧 `team.model` 只保留为执行模型记录，不构成沿用授权。证据缺失、冲突或只有未知来源时先询问。不得用默认值自行替代。Codex 按任务复杂度选择模型支持的 `reasoningEffort`。每次派发（含主会话、子代理和新建会话）都显式传入 `provider`、`model`、`reasoningEffort`，再核对回执的 `expected`、`actual`、`verified`。宿主 `compaction-basic` 发出的 `purpose:'compaction'` 流只核对与预期完全相同的非空 `provider`、`model`，可不带 `reasoningEffort`；普通流及 `request/header` 终态仍核对模型与思考等级，普通模型保护不变。
- **项目接管、职责与替代。** `dsh_resume(root)` 返回并更新该项目的 `team` 档案：执行模型 `model`、`modelStartedAt`、明确用户选择证据 `modelChoice`/`inheritableModel`、`takenOverAt`、实时 `members`/`active`、历史 `historical`/`history` 及替代关系。实时成员仅由本次 `mainIds`、`agents` 核实重建；`watches` 只补充 `active` 任务与监管，不新增成员。历史成员不会仅因在档案中而恢复为实时。派发可带最长 200 字的 `duty`，未传时新建子代理取 `name`；`replaces` 仅在 `dsh_create_agent` 新建替代时有效，旧子 ID 需为同项目且归属可核实的子代理，只记录关联，不唤醒旧代理、不自动创建替身，续接时传会被拒绝。
- **调度归属。** MCP 服务为 `dsh_send_task`、`dsh_create_agent`、`dsh_create_test_session` 强制注入该进程稳定的 `schedulerId`（优先 `CODEX_THREAD_ID`，否则进程内 UUID），不采用调用方提供的值。新的写入派发若遇到同项目其他非空 `schedulerId` 的在途任务会被拒绝；`writeScope: []` 的只读派发不触发此检查。同一 `schedulerId` 仍按 `writeScope` 校验，缺少 `schedulerId` 的旧任务仅沿用原范围检查。
- **旧事项只做兼容。** Codex 调用 `dsh_delegate` 派发新任务会被拒绝；Codex 仍可用 `dsh_topics`、`dsh_trial_status`、`dsh_trial_review` 查询、核对和审阅历史，其他客户端可继续旧流程。旧事项使用独立的 headless profile 与账本，不会自动挂接新的主会话、子代理或调度记录，也不自动迁移，历史记录保留。
- **派发记录与验收。** `dsh_resume` 返回的 `delegation` 按项目汇总：`pending` 为本项目仍在途的 Codex 请求数；`finished` 为保留的已结束请求数；`children` 为其中已结束的子请求数；`parallel` 为派发时同项目另有在途 Codex 请求的已结束记录条数，仅说明插件当时观察到重叠，不能证明真实同时运行。`records` 为最近已结束记录，全局最多保留 100 条，含 `requestId`、`sessionId`、子请求的 `parentId`、`status`、`parallel`、`writeScope`；按 `requestId` 去重，只计 `dsh-agent-codex-` 前缀。`dsh_ack_event` 仅停止等待，不删除已结束记录，重启后仍保留；确认、查询、监听和拒绝不计入派发记录，不保存任务正文。插件只能观察经过自身的派发，无法拦截 Codex 外部编辑。交付须按请求 ID 核对真实分工、并行或串行原因及自做原因；验收未通过的退回原 Agent 修复，不重复派发已受理的任务。
- **新连接生效。** 工具清单、工具说明及初始化规则随新的 stdio 连接生效。保存配置或热加载 DSH 插件不会刷新旧 MCP 连接；Codex 需重启或重新连接 `dsh_agent` MCP 服务，重新完成 `initialize` 并读取 `tools/list`（0.4.0 当前为 27 个工具）。

### 普通会话的只读调研、命名和历史

首次派发前，Codex 使用 `dsh_list_models` 核对用户选定的提供方和模型，用户未指定时先询问。同一对话沿用用户选择，逐任务分配思考等级。仅无可选等级的模型使用 `default`。后续派发仍需显式传入三项参数。插件不改桌面全局默认值，运行中或有未结束任务时拒绝改配。任务完成后对比 `expected`、`actual` 与 `verified`。思考等级表示 DSH 请求参数，不能据此推断上游服务的内部计算量。旧版 MCP 客户端须重新加载工具列表。

桌面端若仅提供 `run_code`，使用固定格式 `inspect(await tools.read({"file_path":"file.txt"}))`。插件只提取 JSON 路径并重新生成单次读取调用，拒绝其他程序和额外参数。

指定 `readOnlyRoot` 时，传入与会话工作目录相同的绝对项目路径，使用空闲会话。任务期间仅放行该会话的 `read` 工具读取项目内普通文件。终端、代码执行、写入、子任务和目录枚举均被拦截。请给出要读的文件路径。等待超时仍保留约束，匹配回合结束后释放。期间不要手动向同一会话发任务或卸载插件。未指定该参数时沿用宿主权限。此功能只约束经宿主工具钩子执行的操作，无法隔离会话已有上下文或宿主自动加载的信息。

插件新建的普通会话统一使用 `GPT · 标题`，省略 `title` 时使用工作目录名。已有 GPT 前缀不重复添加，继续已有会话时不改名。标题由宿主保存，命名失败时不会派发任务。首次读历史省略 `beforeSeq`，若 `hasMore` 为真，下一次传回 `nextBeforeSeq` 作为排他的上界。每页内部从旧到新排列。带筛选条件的超时结果仅包含匹配会话的读取错误，全局排查用 `dsh_list_watches`。

### 可视化调研结论

首版已采用 DSH 内嵌面板。前端通过宿主认证通道访问 `GET /api/dsh-agent-monitor`，每次请求结束后间隔 3 秒刷新。详见[开发交接](./HANDOFF.md)。下段保留早期独立 Web 方案的调研结论，当前无需启动独立服务。

首版可独立运行本机只读服务，复用会话列表、历史、待处理事件和监听列表。令牌仅由服务端持有。展示时不调用确认或答复接口，避免干扰 Codex。事件序号用于还原 DSH 工具调用和可见消息，插件之外的 Codex 操作无法完整还原。事项的父子关系、任务和写入记录来自独立的 SQLite 账本。后续需要逐条推送时再接入宿主事件总线和 SSE。现有回合结束通知不提供完整的逐步推送。

### 中途提问与单次授权

监听期间，DSH 新发出的原生交互请求会让发送或等待工具提前返回。持续监听覆盖该会话后续回合，任务监听只匹配对应请求。普通文本里的问句仍按正常回复处理。

1. 收到 `waiting_input` 时，Codex 根据原任务自行决定常规问题。调用 `dsh_respond`，使用返回的会话和事件 ID，每个问题回答一次。选项使用原标签，自由输入用空的 `selected` 数组和 `custom` 文本。

   ```json
   {"sessionId":"<会话 ID>","eventId":"<事件 ID>","answers":[{"id":"color","selected":["Green"]}]}
   ```

2. 收到 `waiting_approval` 时，核对工具、原因和用户已授权的范围。用相同的两个 ID 和 `decision` 字段提交 `allowed-once` 或 `rejected`。信息不足或涉及新增授权时，用 `desktop` 交回 DSH 桌面。提问也可交回桌面。
3. 回复后用原 `requestId` 调用 `dsh_wait_event`，持续监听可用 `sessionId`。不要重发任务。只对最终结果调用 `dsh_ack_event`。

等待授权或提问时，相关 Codex 在途任务的监管计时暂停，等待事件优先于未确认的监管提示返回；先用 `dsh_respond` 处理，再用原 `requestId` 调用 `dsh_wait_event`。

交互请求仅在当前 DSH 进程中有效。两分钟内无人回答、停止相关监听或插件正常关闭时，插件将请求交给后续处理器。DSH 自身可能提前取消或超时。升级后请退出并重启 Codex，或重新连接 `dsh_agent` MCP 服务以新建 stdio 连接，重新初始化后新工具、工具说明和委派规则才可用。

### 超时后如何继续

以下是 MCP 工具的参数示例。尖括号内的值要替换为工具实际返回的 ID。

先调用 `dsh_send_task`，只等 30 秒。

```json
{
  "sessionId": "<目标会话 ID>",
  "provider": "<用户所选模型的提供方 ID>",
  "model": "<用户所选模型的 ID>",
  "reasoningEffort": "medium",
  "task": "只读分析测试失败原因，返回复现步骤。",
  "timeoutSec": 30
}
```

若返回 `status: "timeout"`，保留原 `requestId`，调用 `dsh_wait_event` 继续等。**不要重复下发原任务**，否则 DSH 可能执行两次。

```json
{
  "requestId": "<上次返回的 requestId>",
  "timeoutSec": 600
}
```

| 结果 | 后续操作 |
| --- | --- |
| `waiting_input`、`waiting_approval` | 用 `dsh_respond` 处理[中途请求](#中途提问与单次授权)，再继续等待原请求 |
| `completed` | 读取 `messages`，核对工作产物及测试结果。回合完成不代表任务符合验收条件 |
| `failed` | 检查 `error`、`reason` 和会话记录。模型调用失败或没有可见回复也可能产生该状态 |
| `supervision` | 非最终回执。按 `eventId` 核实进展后调用 `dsh_review_progress`；不要用 `dsh_ack_event`，不要盲目重发 |
| `timeout` | 检查 `errors`，根据原请求 ID 继续等待。等待超时时 `ok` 也可能为真 |
| 客户端断开或未取得请求 ID | 重连后按会话检查 `dsh_get_events`、`dsh_list_watches` 和近期消息，确认原任务是否已提交 |

完成、失败等最终回执经独立核验后，才调用 `dsh_ack_event`。`status: 'supervision'` 的监管事件不能按最终回执确认，应按 `eventId` 调用 `dsh_review_progress`；`dsh_ack_event` 不会清除监管事件。未确认的最终事件可能在下次等待时再次返回。

```json
{ "eventId": "<已审阅结果的 eventId>" }
```

### 批量派发、任一等待与状态

0.3.0 引入批量派发与任一等待；0.4.0 增加增量状态、受控纠偏和质量口径。

- **并行批量。** `dsh_dispatch_batch({tasks})` 的每项使用与 `dsh_send_task` 相同的参数，自动以后台方式并行派发；逐项返回 `results`、`retrySafe` 和 `unknown`。已送达的任务不要重复派发；`unknown` 或送达状态不明时先查原请求与现场。受容量或写入冲突限制的任务不能并发，按返回结果分批续派。
- **等待任一请求。** `dsh_wait_any({requestIds, timeoutSec})` 一次等待至多 100 个请求，任一有最终或监管事件即返回；未传 `timeoutSec` 默认 120 秒，正常建议 60–180 秒短等待。等待超时后仍应使用原请求 ID 继续等待，不重发任务。已送达但 `unverified` 的回执应保留结果并核对，不能在状态不明时重试派发。
- **增量状态（0.4.0）。** `dsh_status({root,requestIds?,since?,includeHistory?,detail?})` 默认精简；`requestIds` 为 1～100 个非空请求 ID，`since` 传上次响应的 `cursor`，须保持同一查询范围。返回仅改变的数组行及 `removed`（按旧 ID 列出 `active`/`events`/`records`），无变更返回 `unchanged: true` 及 `pending`/`finished`；`metrics` 未变省略。最多保留 128 个快照；无效、过期或跨 scope 的游标回退完整视图，过期带 `reset: true`。旧调度者的已结束结果只计入 `historicalEvents`，传 `includeHistory` 或点名 `requestIds` 可查；`detail: true` 仅用于明确的历史或质量复盘，不作日常轮询。耗时指标中等待与实际执行可能重叠，不能相加当作墙钟耗时。
- **受控纠偏（0.4.0）。** `dsh_review_progress` 的 `correct` 可带 `instruction`（最多 2000 字符，仅 `correct` 可用），经原生下一步注入并保留原授权；注入状态为 `queued`、`received` 或 `expired`。不带 `instruction` 时仅记录纠偏。禁止用 `dsh_ack_event` 确认或清除监管事件。失败时先人工核对现场，再受控停止并缩小范围续派。
- **质量与指标（0.4.0）。** `dsh_ack_event` 可附带 `quality: {outcome, reason?, attempt?}`；`outcome` 支持 `accepted`、`rework`、`takeover`、`assisted`（采纳且有补充）、`superseded`（重复或被替代）、`cancelled`（取消）。基础通过率分母为 `accepted+rework+takeover`，其余三种不混入。指标区分只读与写入、首次写入与后续进度，并按任务类型及思考等级交叉汇总（如 `byTaskType.write.byEffort`）；只统计已反馈结果，未反馈不猜测。确认最终回执不会删除派发记录。

## 配置与运行机制

```text
Codex ── MCP 标准输入输出 ── mcp-server.mjs
                                │ 本机 HTTP
                                ▼
                         DSH 插件 index.js
                                │
                      session/event → turn/end
                                ▼
                     lib/monitor.js 保存结果
                                │
                      返回给正在等待的调用
```

上图展示回合结束时的处理流程。中途交互由 [lib/interactions.js](./lib/interactions.js) 单独监听 `user-questions/request` 和 `approval/request`，回复直接送回发起请求的回合。

正常安装时，插件在任务提交后检查一次状态，随后由 DSH 的 `turn/end` 事件触发读取。启动时对已保存的监听执行一次恢复。结果读取没有每 3 秒一次的周期补查；另有独立的 30 秒监管巡检（见下文「监管事件与审阅」）。如果启动时 DSH 服务尚未就绪，或漏掉结束事件，请按下方排障步骤核查。

| 配置项 | 默认值或示例 | 说明 |
| --- | --- | --- |
| DSH `approved` | `true` | 必须显式启用，缺少批准时插件拒绝启动 |
| DSH `port` | `47839` | 只监听 IPv4 回环地址，不能通过修改 host 开放给其他机器 |
| DSH `portFallback` | `true` | 端口占用时顺序尝试后续 20 个端口，设为 `false` 可关闭 |
| DSH `discoveryFile` | `~/.dsh/dsh-agent-plugin.json` | 连接信息文件。自定义时请指定绝对路径 |
| MCP `DSH_AGENT_PLUGIN_FILE` | 同上 | 自定义连接信息文件时，MCP 进程的这个环境变量必须指向同一文件 |
| 工具 `timeoutSec` | 发送、创建测试会话和等待事件默认 `43200`；`dsh_wait_any` 默认 `120` | 支持 1～43200 秒，提前完成会立即返回；`dsh_wait_any` 未传时默认 120 秒，正常建议 60–180 秒续等 |
| HTTP 等待预算 | 工具等待时间加 300 秒 | 长任务默认最多 12 小时 5 分钟 |
| Codex `tool_timeout_sec` | 建议 `43800` | 给外层工具调用留出余量，配置在 Codex 的服务条目中 |

12 小时是一次等待的上限。模拟时钟测试覆盖了这一边界，真实会话测试验证了单次请求可以超过 300 秒。尚未进行完整的 12 小时连续连接实测。

### 监管事件与审阅

- **30 秒巡检与检查点。** 只对具备 `projectRoot`、`startedAt` 的 Codex 在途任务生效；基线后的 `session/event` 即时更新监管，每 30 秒 tick 使用 `inputs.events()` 的等待授权状态并持久化周期/告警状态。无进展 5、10、15 分钟及累计运行 15、30、60 分钟依次触发检查、警示、介入；相同工具参数 5 次、相同错误 3 次、同一文件读取 5 次或连续 30 步无进展也触发检查。新 `signal` 递增生成 `status: 'supervision'` 事件；等待授权或提问时暂停计时。逐条事件不写盘，只有周期或告警等需要时持久化；异常写入 `errors`。
- **审阅动作。** `dsh_review_progress` 按 `eventId` 和 `action` 处理当前监管：`progress` 核实已达成里程碑，`correct` 记录纠偏并重新观察，`continue` 批准继续。`correct` 可带 `instruction`（最多 2000 字符，仅 `correct` 可用），经原生下一步注入并保留原授权，状态为 `queued`、`received` 或 `expired`；不带时仅记录纠偏。成功仅返回 `ok`、`requestId`、`supervision`。只有当前未处理的 `eventId` 可审阅；审阅后旧信号不再出现，后续 `signal` 增长才产生新事件；重复审阅会被拒绝，禁止用 `dsh_ack_event` 确认或清除监管事件。纠偏后再次停滞会提示重调度（reschedule）。
- **终态与停止。** 终态回执产生后移除监管事件，最终回执仍用 `dsh_ack_event` 确认。不得因告警、超时或失败盲目重发或自动停止；失败时先人工核对现场，确有必要且确认安全时，才用 `dsh_stop_agent` 停止当前匹配请求并等待终态、确认容量释放，之后让原代理缩小范围并降低一级 `reasoningEffort` 续派，仍停滞才重排。若停止返回 `already_completed`，表示原请求在停止前已自然结束，应保留原请求并核对终态结果，不能视为重发许可。

### 文件与隐私

- 连接信息文件包含访问令牌。不要上传、公开打印或复制到 README、日志和问题报告中。
- 事件文件在连接信息文件路径后追加 `.events.json`，默认文件名为 `dsh-agent-plugin.json.events.json`。其中可能包含待确认的任务回复。请限制文件访问权限，审阅后及时确认事件。
- 提交任务前核对工作目录、会话身份和权限。插件将你提供的任务交给 DSH，模型调用和工具执行遵循 DSH 当前配置。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| Codex 找不到工具，或工具说明、委派规则仍是旧版 | 检查 Node.js 和 `mcp-server.mjs` 的绝对路径，运行[安装指南](./INSTALL.md)中的 `tools/list` 示例，0.4.0 当前应为 27 个工具；重启 Codex 或重新连接 `dsh_agent` MCP 服务，以新 stdio 连接重新初始化。保存配置或热加载 DSH 插件不会刷新旧连接 |
| 工具存在但连接失败 | 检查 DSH 是否已启动，目录联接是否指向仓库根目录，桌面配置是否启用插件，两端是否读取同一连接文件 |
| 会话列表与侧栏不同 | 检查是否已归档、是否为子会话。未分组且无法读取来源的会话可能被过滤 |
| DSH 已结束但没收到结果 | 先查未确认事件，再查监听错误和会话历史。若出现 `readSession` 未就绪错误，等 DSH 启动完成后核对历史，再为后续回合建立监听 |
| 同一结果反复出现 | 按 `eventId` 确认已处理事件。仅停止监听不会清除历史结果 |
| 任务提前超时 | 检查本次 `timeoutSec`、Codex 的 `tool_timeout_sec` 和当前加载的服务版本。先确认原任务状态再决定是否重试 |
| Codex 调用 `dsh_delegate` 被拒绝 | 这是旧事项兼容边界。新任务改用 `dsh_send_task` 交项目主会话，或由 Codex 独立调度子代理；`dsh_topics`、`dsh_trial_status`、`dsh_trial_review` 仍可查询和审阅历史，其他客户端可继续旧流程 |
| 主会话正在运行，是否新建 | 不新建。按实际绝对 `cwd` 核实归属后等待原请求；只有主会话缺失、已归档或已被手动接管，才用 `dsh_create_test_session` 携首任务创建 |
| 移动目录后失效 | 同时检查 DSH 的目录联接和 Codex 的 `args`，两者都需要指向新位置 |

## 更新与测试

更新前确认没有重要任务执行，退出 DSH，在仓库根目录运行以下命令。若有本地改动，先妥善保留。

```powershell
git status --short
git pull --ff-only
node --test
```

测试通过后重启 DSH，退出并重启 Codex 或重新连接 `dsh_agent` MCP 服务，让新 stdio 连接重新初始化并核对 27 个工具，再按[安装指南](./INSTALL.md)验证连接。停用时可移除自己添加的 DSH 插件条目和 Codex 服务条目，再重启两端。保留源码和未处理的事件，直到确认不再需要。

## 源码导航

| 文件 | 职责 |
| --- | --- |
| [index.js](./index.js) | DSH 宿主入口、会话操作和本机 HTTP 服务 |
| [mcp-server.mjs](./mcp-server.mjs) | MCP 工具声明与请求转发 |
| [lib/monitor.js](./lib/monitor.js) | 回合匹配、事件持久化和确认 |
| [lib/status-delta.js](./lib/status-delta.js) | `dsh_status` 增量快照、游标与 `removed`/`unchanged` 计算 |
| [lib/supervision.js](./lib/supervision.js) | 30 秒监管检查点与审阅动作 |
| [lib/team.js](./lib/team.js) | 项目接管档案、职责、替代关系、执行模型与用户模型选择证据 |
| [lib/interactions.js](./lib/interactions.js) | 原生提问、单次授权和超时交接 |
| [lib/timeout.js](./lib/timeout.js) | 统一等待上限 |
| [lib/discovery.js](./lib/discovery.js) | 写入和清理连接信息 |
| [tests](./tests) | 宿主接口、消息匹配、重启恢复与超时测试 |
