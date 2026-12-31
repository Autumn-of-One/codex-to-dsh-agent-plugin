# Codex to DSH Agent Plugin

**禁止 DSH 使用 PowerShell。** Codex 不得向主会话或子 Agent 派发或批准 PowerShell 命令。DSH 应在授权范围内使用原生工具读写文件，无法完成时交回 Codex。插件会拦截派发任务直接调用的 `pwsh` 等工具。通过脚本或其他工具间接调用同样禁止，插件无法拦截所有间接调用。

![Windows](https://img.shields.io/badge/Windows-Desktop-0078D4) ![Node.js](https://img.shields.io/badge/Node.js-26%20tested-43853D) ![MCP](https://img.shields.io/badge/MCP-stdio-5442A9)

**让 Codex 把 DeepSeek Harness（DSH）当作执行 Agent。** 你告诉 Codex 要达到什么目标，DSH 负责执行，Codex 负责回答中途提问、检查结果，必要时再让 DSH 修改。

获用户授权后，授权范围内所有 DSH 能做的实现、修复、测试、文档和独立审查（含后续工作）必须委派。Codex 负责规划、接口、备份授权、协调、集成、本机必要操作及独立验收，不以禁 PowerShell 为由接管可拆分的编码。先列清可委派的分工和依赖：独立且无写入冲突的同时后台派发；主会话忙也检查并使用可用子代理，满额分批；有依赖或写冲突才串行。未通过验收的退回原 Agent 修复；交付按请求 ID 核对真实分工、并行或串行原因及自做原因，查询和等待不计作派发。给 DSH 简洁任务简报，避免重复；数据在本地处理并脱敏，仅提供最小必要样例。

[让 AI 安装](#安装) · [使用示例](#使用示例) · [常见问题](#常见问题) · [技术文档](./TECHNICAL.md)

## 工作原理

```mermaid
flowchart TD
    A[你提出目标和验收条件] --> B[Codex 选择会话并下发任务]
    B --> C[DSH 执行任务]
    C -->|中途提问| D[Codex 在授权范围内回答]
    D --> C
    C -->|本轮结束| E[Codex 检查成果]
    E -->|需要修改| B
    E -->|验收通过或遇到阻碍| F[向你汇报]
```

## 核心功能

- **桌面独立调度**　Codex 拆分任务、分别验收并汇总。DSH 主会话可以独立执行工作，三个原生子代理可同时执行其他工作。主会话空闲时仍可唤醒子代理。参见下方的调度流程。
- **Agent 监控**　在 DSH 左侧打开「Agent 监控」。顶部「项目」可切换全部项目或单个项目，统计、路由和卡片同步筛选。项目路径下直接展示主会话路由图。默认路由图按 Git 项目根目录分组。顶部为 Codex，下面依次是 DSH 主会话和三个子代理位置。休眠池卡片依次显示上下文用量进度条、百分比和英文思考等级（如 Low、Medium、High），缺失的数值或等级显示为「—」。代理名称最多显示一行，模型名称最多显示两行。悬停可查看完整名称，点击代理或展开卡片详情可查看完整名称、模型和实际工作目录。可切换至「卡片」查看分类列表。无 Git 仓库时沿用工作目录。
  面板仅显示 Codex 委派的会话、来源可核实的子代理及 Codex 派发的事项。连续委派可复用休眠子代理。手动或其他客户端续聊后，面板从 DSH 会话记录恢复最近一次已结束的 Codex 任务及可核实的子代理，标注「Codex 历史」。历史记录不授予派发权限，手动会话仍受接管保护。归档会话、仅监听或修改标题的会话不会纳入统计。旧版会话只显示本机已核实并登记的完成回合。升级后需重新接入新版 MCP 服务才能标记新请求。
  面板打开后，活跃时约每秒刷新，空闲时约每 3 秒刷新。动画由观测到的状态变化触发。若任务在两次刷新之间开始并结束，可能只看到最终状态。
- **继续工作**　复用项目主会话的上下文。普通手动会话可按授权监听，不能直接接管派发。
- **项目路由**　同一项目复用已核验的 DSH 主会话，缺失时由 Codex 随首份任务创建。Codex 可直接给主会话和最多三个并发子代理分派任务。旧事项工具只供兼容。
- **实时监听**　DSH 通过原生事件通知回合结束，无需定时轮询结果；Codex 在途任务另每 30 秒巡检并生成监管信号。`dsh_wait_any` 未传超时默认 120 秒，正常按 60–180 秒短等待后以原请求续等；已送达但 `unverified` 的回执保留供核查，不重复派发。
- **中途决策**　Codex 可以回答 DSH 的原生提问，处理单次操作授权。
- **多轮协作**　Codex 对照验收条件复核结果，把具体问题交回 DSH 修正。
- **长时间等待**　单次最长等待 12 小时，提前收到结果就能继续。`dsh_wait_any` 可一次等待至多 100 个请求，未传 `timeoutSec` 默认 120 秒；无结果时建议以 60–180 秒续等，不重发。
- **断线恢复**　本机保存监听记录和未确认的最终结果，重连后可以查询。
- **并行批量与增量状态**　`dsh_dispatch_batch({tasks})` 自动并行后台派发，逐项返回结果。`dsh_status({root,requestIds?,since?,includeHistory?,detail?})` 默认精简：传上次 `cursor` 与同一查询可查改变行、`removed` 或 `unchanged`；旧调度者终态只计 `historicalEvents`，`includeHistory` 或点名 ID 可查，`detail: true` 仅用于复盘。
- **受控纠偏与质量反馈**　`dsh_review_progress` 的 `correct` 可带不超过 2000 字符的 `instruction`，经原生下一步注入并保留原授权，状态为 `queued`/`received`/`expired`；不带时仅记录。`dsh_ack_event` 的 `quality` 新增 `assisted`、`superseded`、`cancelled`，指标按任务类型及等级交叉汇总。
- **旧事项兼容**　保留旧版长期事项账本与工具。Codex 不用 `dsh_delegate` 派发新任务，仍可查询审阅历史；其他客户端可继续旧事项流程。旧事项不会自动挂接到新主会话或子代理。

## 安装

在装有 DSH 桌面端的 Windows 电脑上，复制下面这段话给能操作本机的 Codex 或其他 AI。

```text
请帮我安装 https://github.com/Autumn-of-One/codex-to-dsh-agent-plugin
阅读仓库中的 INSTALL.md，检查环境，备份现有配置，接入 DSH 和 Codex。
确认 DSH 空闲后再重启。安装完成后列出未归档会话验证连接，不要发送任务。
```

## 使用示例

安装后直接在 Codex 里说出需求。首次委派时为该项目核实 DSH 主会话，缺失才随首份任务创建；后续对话优先复用。

**查看会话**

> 列出 DSH 未归档的会话，显示标题、工作目录和运行状态。先不要发送任务，等我选择。

**监听正在执行的任务**

> 监听我选中的 DSH 会话，不追加指令。等本轮结束后，核对它做了哪些修改、跑了哪些测试，再向我汇报。

**委派开发任务**

> 让 DSH 在当前项目主会话里修复失败测试。先复现问题，再做最小修改。你负责检查改动并重新运行测试，发现问题就交回 DSH 修正。不要修改测试来迁就实现。

**处理执行中的问题**

> DSH 中途提问时，常规技术选择由你根据原目标决定。涉及扩大任务范围或新增权限时，先问我。

**连续检查多轮结果**

> 让 DSH 逐项处理我列出的问题。每解决一项，你先核对验收条件，通过后再下发下一项。遇到阻碍就停下来告诉我。

## 常见问题

**`dsh_delegate` 和旧事项还能用吗？**

它仅保留作旧事项兼容。Codex 调用 `dsh_delegate` 派发新任务会被拒绝，历史记录不会被删除；Codex 仍可用 `dsh_topics`、`dsh_trial_status` 和 `dsh_trial_review` 查询、核对和审阅旧事项，其他客户端可继续旧流程。旧事项不会自动挂接到新的主会话或子代理。新任务请按[桌面独立调度流程](#桌面独立调度流程)交给项目主会话或由 Codex 独立调度的子代理，模型规则不变。旧流程细节见 [事项 Agent 兼容说明](./TOPIC-AGENTS.md)。

**能指定模型和工作模式吗？**

每次新对话第一次派发前，Codex 先列出可用模型。模型以用户本次明确选择优先，同一对话沿用用户已选；只有 `team.inheritableModel` 有明确用户选择证据（`modelSource: 'user'`；`inherited` 为沿用，继承不会改写选择），且项目目录与实时团队核实一致时，新对话才可沿用；旧 `team.model` 只是执行模型记录。否则必须询问。模型不可用时重新询问，禁止自行默认或替换。思考等级由 Codex 按任务分配，简单查询用低档，常规开发用中档，复杂调试和架构任务用高档，以所选模型支持的等级为准。宿主发出的 `purpose:'compaction'` 压缩流在与预期完全相同的非空 `provider`、`model` 下可不带 `reasoningEffort`；普通流及终态仍核对模型和思考等级。工作模式仍由 DSH 控制。运行中的会话可监听，等待结束后再派发新任务。

**关掉 Codex 后还能自动继续吗？**

Codex 回合结束后，插件无法主动唤醒它。重新连接后，可以让 Codex 查看未确认的结果。中途提问只在当前 DSH 进程内有效，默认两分钟无人回答就交回桌面处理。

**等待超时，任务会停止吗？**

超时或停止监听都不会取消任务。用原 `requestId` 继续调用 `dsh_wait_event`，不要重复下发。确需中止时，先复核原请求与现场，再用 `dsh_stop_agent` 停止当前匹配请求并等待终态；不得自动停止或盲目重发。

**测试会话会修改文件吗？**

可能会。新会话只隔离对话上下文，仍能按 DSH 的权限操作文件。建议使用专门的测试目录。

## 更新与卸载

**更新**　把下面这段话发给 Codex。

> 请更新 codex-to-dsh-agent-plugin。先检查本地改动并备份配置，按 TECHNICAL.md 更新和测试。等 DSH 空闲后再重启，重建 Codex 到 dsh_agent 的新 stdio 连接，确认 0.4.0 的 27 个工具并验证连接。

**卸载**　如果暂时不用插件，可以保留源码和记录。

> 请卸载 codex-to-dsh-agent-plugin。先备份配置，只移除本插件在 DSH 和 Codex 中的注册及目录联接。保留源码、会话和未处理的结果，确认其他插件的配置未变。

## 新对话与接管

用户要求 DSH Agent 协助时，Codex 先用 `dsh_resume` 传入绝对项目目录 `root`，按返回的 `instructions` 工作。MCP 初始化首行说明 Codex 的职责。模型与会话查询也返回[同一份规则](./lib/instructions.js)。旧连接可读规则，使用新增工具仍需新建 MCP 连接。

- 接管先按当前项目现场恢复：用原请求 ID 继续等待，用 `dsh_get_events` 领取详情，独立核验后确认最终回执。遇到 partial、unknown 或 unverified 先检查，切勿重复发送。`dsh_health` 统计全局连接、监听及回执，`dsh_resume` 只看当前项目并更新接管档案。
- `dsh_resume` 的 `team` 是跨对话项目接管档案，按本次 `mainIds`、`agents` 重建实时成员，`watches` 仅补充在途任务和监管状态，不会新增成员；保留模型、职责、历史成员及 `replaces` 替代关系，并记录 `takenOverAt`。历史成员不会仅因在档案中而恢复为实时。`team.model` 保留为最新执行模型记录；可沿用的明确用户选择证据单独放在 `team.modelChoice` 和 `team.inheritableModel`（来源 `user`/`inherited`），且须项目目录、实时团队核实一致，否则重新询问；档案不是模型授权。
- `dsh_resume` 的 `delegation` 只汇总本插件观察到的项目 Codex 派发：`pending` 是在途请求数，`finished` 是保留的已结束记录数，`children` 是其中已结束的子请求数，`parallel` 是派发时同项目另有在途 Codex 请求的已结束记录数，不是真实同时运行的证明。`records` 是最近已结束记录（全局最多 100 条），含 `requestId`、`sessionId`、子请求的 `parentId`、`status`、`parallel` 和 `writeScope`；按请求去重，只计 `dsh-agent-codex-` 前缀。`dsh_ack_event` 只停止等待且不删除已结束记录，重启后仍保留；查询、监听和拒绝不计入，不存任务正文。只能观察经过插件的派发，无法拦截 Codex 外部编辑。
- 三个派发入口支持 `writeScope`。文件示例为 `["index.js","lib/**"]`。默认 `["**"]` 独占项目写入，`[]` 声明只读。工具级只读须传 `readOnlyRoot`。声明只做调度检查，无法限制外部编辑器或越界写入。请求结束即释放，超时保留。Codex 自己写文件前也要核对占用。MCP 为三个派发入口强制注入同进程稳定的 `schedulerId`（优先 `CODEX_THREAD_ID`，否则进程内随机 UUID）：同项目已有其他非空 `schedulerId` 的在途任务时，新的写入派发会被拒绝；`writeScope: []` 的只读派发不触发此检查。相同 `schedulerId` 仍按 `writeScope` 校验；缺少 `schedulerId` 的旧任务沿用原范围检查。
- 派发可带最长 200 字的简短 `duty`，用于团队档案与监管；未传时新建子代理取 `name`。`replaces` 仅可在 `dsh_create_agent` 新建时指定同项目、归属可核实的旧子代理 ID；只记录替代关系，不唤醒旧代理、不自动创建替身，续接旧子代理时不能传。
- Codex 按工作区规则为同一任务指定共用 `backupDir`，格式为工作区下 `.backup/YYYYMMDD-HHmmss` 的绝对路径。由执行者完成备份，Codex 核验首次备份、实际差异和测试。重要节点维护 HANDOFF.md。
- 查询时 `watches` 的最近活动仍提示 5 分钟检查、10 分钟疑似停滞；等待授权和提问单列。上下文达到 70%、85%、95% 时分级提醒。用量汇总来自可见会话的助手消息，排除继承历史，缺失字段不估算，不代表账单。
- Codex 在途任务每 30 秒巡检，并结合 `session/event` 更新监管。无进展达到 5、10、15 分钟依次检查、警示、介入；累计运行达到 15、30、60 分钟依次检查、警示、介入。相同工具参数 5 次、相同错误 3 次、同一文件读取 5 次或连续 30 步无进展也触发检查。等待授权或提问时暂停计时。
- 监管以 `status: 'supervision'` 事件返回，不是最终回执。用 `eventId` 核实进展、文件和阻断后调用 `dsh_review_progress`：`progress` 确认已核实的里程碑，`correct` 记录纠偏并重新观察，`continue` 批准继续。`correct` 可带 `instruction`（最多 2000 字符，仅 `correct` 可用），经原生下一步注入并保留原授权，状态为 `queued`、`received` 或 `expired`；不带 `instruction` 时只记录纠偏。审阅只处理当前信号，同一 `eventId` 不能重复，禁止用 `dsh_ack_event` 确认或清除监管事件；等待事件排在未确认监管提示之前。
- 告警、超时或失败都不得盲目重发。失败时先人工核对现场，确有必要且确认可安全停止时，才用 `dsh_stop_agent`（当前 `sessionId`、`requestId`）停止原任务并等待终态、确认容量释放；之后让原代理缩小范围并将 `reasoningEffort` 降低一级续派，仍停滞才调度重排（reschedule）。若停止返回 `already_completed`，表示原请求在停止前已自然结束，应保留原请求并核对终态结果，不能视为重发许可。无自动重试、自动停止或清理。

## 桌面独立调度流程

1. **先确认模型并划分工作。** 每个新对话首次派发前先调用 `dsh_list_models`；模型以用户本次明确选择优先，同一对话沿用用户已选；`dsh_resume` 的 `team.inheritableModel` 仅在用户明确选择且项目目录与实时团队核实一致时可沿用，否则必须询问。Codex 按任务分配模型支持的 `reasoningEffort`，每次派发都显式传 `provider`、`model` 和 `reasoningEffort`。先列出可委派的分工和依赖：独立无冲突的工作同时后台派发，主会话忙时也检查并使用可用子代理，满额分批，有依赖或写冲突才串行。新增工具、工具说明和初始化时返回的委派规则须由 Codex 新建 stdio 连接并完成 `initialize` 才生效；仅保存配置或热加载 DSH 插件不会刷新旧连接。
2. **按项目核实并复用主会话。** 用 `dsh_list_sessions` 按会话实际 `cwd` 的绝对路径核对项目与运行状态，再以候选会话 ID 为 `parentId` 调 `dsh_list_agents` 核对归属、子代理和容量。跨 Codex 对话复用同一项目的主会话，小任务直接调用 `dsh_send_task` 交给主会话。主会话忙时仅同一任务等待原请求；其他独立无冲突任务必须并行使用可用子代理，满额分批，不得新建重复主会话；只有主会话缺失、已归档或已被手动接管，才调用 `dsh_create_test_session` 新建，并将首份任务放在该调用的 `task` 中，不要再单独派发一次。仅当用户明确要求在同一目录另开主会话时，才可传 `newMainRequested: true`。忙碌、超时或重试均不适用。
3. **子代理由 Codex 独立调度。** 需要分工时，用 `dsh_list_agents` 检查已有执行者和容量，优先用 `dsh_send_task` 唤醒合适的休眠子代理；缺少所需职责时再用 `dsh_create_agent` 创建。新建传 `parentId`、唯一英文 `name`、可选显示名 `title`、`task`、简短 `duty` 及模型参数；续接传 `parentId`、原有子会话的 `sessionId`、任务及模型参数。派发时可带 `duty`，用于团队档案与监管。仅确认原团队不可恢复时才新建替代并传 `replaces`（旧子 ID）；它只记录关联，不唤醒旧代理，不自动创建替身。能并行的任务用 `background: true` 同时派发，先移交全部再分别等待；互不依赖且写入范围不重叠才并行，有依赖或文件冲突的串行。容量满时等待空位，不能重复派发已受理的任务。
4. **分别等待、核对和验收。** 对每个已受理请求用 `dsh_wait_event` 分别等待并保留原 `requestId`；收到最终文本和模型回执后，由 Codex 检查改动、完成集成并按验收标准核对。未通过验收的退回原 Agent 修复，需要时让 DSH 补测，避免重复劳动。可用 `dsh_get_events` 恢复未确认结果；`status: 'supervision'` 按 `eventId` 调用 `dsh_review_progress`，不要用 `dsh_ack_event` 清除。最终回执独立核验后才用 `dsh_ack_event` 确认。停止任务前先复核，必要时用 `dsh_stop_agent` 提供当前 `sessionId`、`requestId`，等待终态并确认容量释放；不要盲目重发或自动停止。交付简报列出文件、要点、测试和遗留项，并按请求 ID 核对真实分工、并行或串行原因及自做原因。

0.3.0 引入 `dsh_dispatch_batch` 并行派发（仍须独立无冲突，返工重试先看 `results`/`retrySafe`/`unknown`）与 `dsh_wait_any` 任一等待（至多 100 个）。0.4.0 起，`dsh_wait_any` 未传 `timeoutSec` 默认 120 秒，正常按 60–180 秒短等待，超时后用原 `requestIds` 续等且不重发；已送达但 `unverified` 的回执保留供核查。`dsh_status({root,requestIds?,since?,includeHistory?,detail?})` 默认精简：传上次响应的 `cursor` 作 `since`，以同一查询取增量，返回改变的数组行及 `removed`，无变更返回 `unchanged: true`；最多保留 128 个快照。旧调度者的已结束结果只计入 `historicalEvents`，传 `includeHistory` 或点名 `requestIds` 可查；`detail: true` 仅用于明确的历史或质量复盘。`dsh_review_progress` 的 `correct` 可带 `instruction`（最多 2000 字符），经原生下一步注入并保留原授权，状态为 `queued`/`received`/`expired`；不带时仅记录纠偏。禁止用 `dsh_ack_event` 确认监管事件；已结束的停止请求返回 `already_completed`。`dsh_ack_event` 的 `quality.outcome` 支持 `accepted`、`rework`、`takeover`、`assisted`（采纳且有补充）、`superseded`（重复或被替代）、`cancelled`（取消）；基础通过率分母为 `accepted+rework+takeover`，按任务类型及等级交叉汇总（如 `byTaskType.write.byEffort`），指标区分只读/写入与首次写入/进度，只统计已反馈的结果。

新建子代理结果直接交给插件。续接时仅移出与本次请求匹配的父会话完成通知。回执 `notification` 取值为 `caller`、`suppressed` 或 `unconfirmed`。最后一种表示无法确认通知隔离，应检查主会话。人工插话、主动通信、运行中强制重载及宿主版本变化都可能影响隔离。

`dsh_delegate` 只为旧事项兼容。Codex 调用它派发新任务会被拒绝；`dsh_topics`、`dsh_trial_status` 和 `dsh_trial_review` 仍可查询、核对和审阅历史，其他客户端可继续旧事项流程。旧事项使用独立的 headless profile 与账本，和上述独立调度分开运行，不会自动挂接到新的主会话、子代理或调度记录，历史账本保留。详见 [事项 Agent 兼容说明](./TOPIC-AGENTS.md)。

## 更多文档

- [0.4.0 交接说明](./HANDOFF-0.4.0.md) · 增量状态、受控纠偏与质量反馈
- [0.3.0 交接说明](./HANDOFF-0.3.0.md) · 调度、模型核验与实测结果
- [历史开发交接](./HANDOFF.md) · 内嵌监控面板、验收结果与下一步
- [安装指南](./INSTALL.md) · 环境检查、两端配置与连接验证
- [技术文档](./TECHNICAL.md) · MCP 工具、事件处理、配置与排障
