# DSH Agent 监控与独立调度交接

更新于 2026-12-29 · [codex-to-dsh-agent-plugin](https://github.com/Autumn-of-One/codex-to-dsh-agent-plugin) · DSH `0.3.0-rc.4` · 插件 `0.2.0`

**正式桌面插件已热加载并通过四路实测。** Codex 负责拆分任务、选择执行者、收取各路结果并汇总。一个项目通常复用一个 DSH 主会话。主会话执行自己的一份任务，另有最多三个子代理同时工作。Codex 位于路由图顶部，不占这四个执行位置。可保留的休眠子代理数量不受三个并发位置限制。

**接手时面板为空是预期状态。** 本次已归档 11 个 Codex 主会话，关联的 10 个子代理随父会话退出监控。其余 8 个 DSH 会话保留。旧测试和调研会话 ID 仅供查证。新任务请按下方步骤选择或创建主会话。

**成果在本机工作树。** 当前分支 `main`，HEAD 为 `ffe6635`。改造尚未提交、推送或发布。先运行 `git status --short`。仅查看 `git diff` 会漏掉未跟踪的 [client.js](./client.js)、[lib/direct.js](./lib/direct.js)、[lib/dashboard.js](./lib/dashboard.js)、模型与标题模块、本文和新增测试。保留现有修改，不要重置工作树。

## 从空面板开始协作

在 DSH 左侧打开 **Agent 监控**。默认「路由」按项目展示任务，「卡片」按状态分类。点击代理只打开只读详情，可查看调度来源、父会话、模型、思考等级、上下文、耗时和实际工作目录。派发、停止、唤醒均由 Codex 调用 `dsh_agent` 的 MCP 工具完成。

例如，用户可以这样委派四路只读复核。

> 请在这个项目里用 DSH 做四路只读复核。主会话检查目录，三个子代理分别检查文档、配置和测试。各自只给出自己的结论，不再委派。由 Codex 核对四份结果并汇总。

### 首次派发与复用

1. **确认连接和模型。** 检查 MCP 工具列表中有 `dsh_list_agents`、`dsh_create_agent`、`dsh_stop_agent`，并确认 `dsh_send_task` 支持 `background`。新对话首次委派先调 `dsh_list_models({})`。用户未指定模型时先询问，同一对话沿用用户选择。Codex 从该模型的 `reasoningEfforts` 中按任务复杂度选择等级。每次派发都显式传 `provider`、`model`、`reasoningEffort`。
2. **选择主会话。** 用 `dsh_list_sessions({})` 核对目录和运行状态，用 `dsh_list_watches({})` 查在途请求。只复用本项目中归属明确、未归档、未被手动接管的空闲主会话。没有合适会话时调用 `dsh_create_test_session`，它会创建、命名并立即下发第一份任务，不要再派发同一份。新建普通会话带 `GPT · ` 前缀。
3. **安排另外三路。** 拿到主会话 `sessionId` 后将它作为 `parentId` 调用 `dsh_list_agents`。从 `agents` 里按职责查找可复用的子代理，查看 `capacity.running` 和 `capacity.limit`。每个空位优先唤醒合适的休眠代理，缺少该职责时才新建。主会话空闲时也可以单独唤醒子代理。
4. **分别收结果。** 要并发时，对每份任务使用 `background: true`。收到 `status: "accepted"` 后记录该路的 `sessionId`、`requestId` 和子代理的 `runId`，先派完其余任务，再按请求分别等待。可并发执行的任务应互相独立，涉及写入时先确认授权并划分文件范围。

以下是 MCP 调用示例，使用 JavaScript 风格的参数表示。变量 `provider`、`model`、`reasoningEffort` 来自本次选择，`cwd` 是已存在的绝对工作目录。只读示例中四路共用同一目录。若目录不同，每路的 `readOnlyRoot` 应分别匹配该会话的实际 `cwd`，不能直接套用面板展示的 Git 根目录。

```js
const opts = { provider, model, reasoningEffort, readOnlyRoot: cwd, background: true }
const main = await dsh_create_test_session({
  ...opts, cwd, title: '项目复核', task: '只读检查目录结构，只返回本路结论，不再委派。'
})
// 确认 main.status 为 accepted 再继续。已有主会话时改用 dsh_send_task。
const parentId = main.sessionId
const pool = await dsh_list_agents({ parentId })
// 以下示例假定是新建主会话，三个位置均空闲。已有代理时按下节复用。
const docs = await dsh_create_agent({ ...opts, parentId, name: 'docs', title: '文档复核', task: '只读核对文档入口。' })
const config = await dsh_create_agent({ ...opts, parentId, name: 'config', title: '配置复核', task: '只读核对插件配置。' })
const tests = await dsh_create_agent({ ...opts, parentId, name: 'tests', title: '测试复核', task: '只读检查测试覆盖。' })
```

`name` 使用父会话内唯一的 ASCII 名称，`title` 可使用中文。已有主会话的下一轮用 `dsh_send_task({ ...opts, sessionId: parentId, task })`。先检查每个派发响应，只有已受理的请求才进入等待流程。若返回 `rejected`，核对会话归属、并发余量、模型及目录后再决定如何处理。

### 定向停止与重新唤醒

以停止上例中的文档复核为例。只对仍在执行的目标发出停止，其他三路继续使用原请求。

| 顺序 | 调用 | 核对要点 |
|---|---|---|
| 1 | `dsh_stop_agent({ sessionId: docs.sessionId, requestId: docs.requestId })` | 同时核对会话与当前请求。接口会拒绝过期请求或无法确认归属的回合。停止已受理后仍需等最终回执。 |
| 2 | `dsh_wait_event({ requestId: docs.requestId, timeoutSec: 30 })` | 实测主动停止返回 `status: "failed"`、`reason: "aborted"`。检查中断前已有输出或写入，保留并核对这份独立回执。 |
| 3 | `dsh_list_agents({ parentId })` | 等目标从 `settling` 等过渡状态进入 `sleep`，并确认有可用位置。 |
| 4 | `dsh_send_task({ ...opts, parentId, sessionId: docs.sessionId, task: "继续刚才的文档复核，先确认已完成部分，再补齐剩余项。" })` | 保留原子会话 ID，记录新的 `requestId` 和 `runId`。正常休眠后的复用也使用这一步。 |

续做能沿用原会话上下文。实测通过随机续做码和原始参数核验，按题目要求重列了完整表格。没有验证从中断的字符或工具调用位置精确恢复。涉及文件或外部操作时，先检查已发生的变化，避免重复执行。`dsh_unwatch_session` 只处理监听关系，停止执行请用 `dsh_stop_agent`。

### 等待、核对与确认回执

- 对每个已受理请求分别调用 `dsh_wait_event({ requestId, timeoutSec: 30 })`。返回 `timeout` 时用原请求继续等待。连接中断后先用 `dsh_get_events({ requestId })` 找未确认结果，再查 `dsh_list_watches({})`。不要因超时重复派发。
- 遇到 `waiting_input` 或 `waiting_approval` 时，在用户授权范围内调用 `dsh_respond`，传 `sessionId`、`eventId` 和相应的 `answers` 或 `decision`。之后按原请求继续等待。只有最终回执才可确认。
- 核对请求归属、`status`、`reason`、`messages` 及 `expected`、`actual`、`verified`。模型参数通过核验后还要独立检查任务输出。每份已复核的最终事件用 `dsh_ack_event({ eventId })` 单独确认，包括主动停止的旧请求和续做的新请求。只确认自己已核对的事件。
- 需要追溯时用 `dsh_read_session({ sessionId, limit: 100 })`，再把 `nextBeforeSeq` 作为 `beforeSeq` 读取更早记录。历史分页和只读边界见[技术文档](./TECHNICAL.md)。跨批次的事项 Agent 使用另一套 `dsh_topics` / `dsh_delegate` 流程，保留对插件自身目录的保护，详见[事项说明](./TOPIC-AGENTS.md)。

## 路由图怎么看

| 画面 | 含义 |
|---|---|
| 执行位置 4 / 4 | 一个 DSH 主会话和三个子代理占用位置。路由位置包含工作中和等待中，顶部两项分别统计。子代理并发余量以 `dsh_list_agents` 为准。 |
| 已派发、已唤醒 | 首次派发和复用已有子会话分别显示。唤醒时 Codex 节点、代理卡片和调度记录同步提示，随后进入工作中。 |
| 橙色「已停止」 | DSH 结束事件同时满足 `reason.kind === "aborted"` 和 `reason.reason.kind === "user"`。可续接子代理释放位置，带橙色标签进入休眠池。主动停止不计入异常或完成。其他失败及来源不明的中断仍显示红色异常。 |
| 回流中、休眠池 | 成功结束后显示回流动画，可续接代理回到休眠池。进度条表示上下文用量，详情可查百分比。点击不会唤醒。 |

展开路由下方事件可查看打开面板后该路由最近 12 条记录。记录时间为面板观察时间。任务可能在两次轮询之间完成，核对真实并发时查看各会话的 `turn/start`、`turn/end`。没有可核实的调度队列时不显示排队数量。

## 正式插件实测与归档

2026-12-29 在本机 DSH 桌面插件上使用隔离目录和只读范围，四路测试采用用户选择的 `magpie` / `antdigital/deepseek-v4.1-flash-1214`，思考等级 `low`。这是本轮实测配置，下一次新对话按用户选择派发。下表按测试阶段分别统计。

| 阶段 | 结果与本机证据 |
|---|---|
| 监控与分组 | 验证了 Codex 来源筛选、历史登记、项目根目录分组、实际目录详情和路由事件展开。早期[路由回放](./test-workspace/routes-live-0305/replay.html)保留了首次创建、单独唤醒和并发唤醒的画面。 |
| [独立调度](./test-workspace/direct-1142/验收记录.md) | 三轮四路并发，另有两次主会话空闲时的单独续接。共 14 份回执。主会话只有 3 个明确派发的回合。3 个子代理首次直接交付，后续 8 次复用子会话，其中主会话忙碌时 6 次、空闲时 2 次。8 条完成通知均在主模型消费前移出。 |
| [停止功能初测](./test-workspace/direct-1142/stop-20261229-115832/实测记录.md) | 只停止「货单核算」，另外三路各自保持原请求并完成。续做找回原始参数和随机码，303 行核对通过。当时面板误报「异常」和「已派发」，该记录反映修复前的表现。 |
| [显示修复后两轮复测](./test-workspace/direct-1142/ui-stop-20261229-120353/验收记录.md) | 首轮 376 行通过，主会话和周期任务在唤醒前先完成，未满足三路持续运行到唤醒后的时序断言。第二轮加长其他任务，586 行和完整时序均通过。两轮共 962 行、10 份回执，均已复核确认。 |
| [会话归档](./test-workspace/archive-20261229-121017/targets.json) | 逐一核对 Codex 请求或历史登记及已完成状态，用 DSH 侧栏原生「归档会话」处理 11 个主会话。10 个子代理随父会话隐藏，21 份会话文件的 SHA-256 与备份一致。其余 8 个会话仍在。[归档后四项计数均为 0](./test-workspace/archive-20261229-121017/after.png)。 |

### 最后一轮的监控画面

| 本地时间 | 执行位置 | 从画面和事件核对的结果 |
|---|---|---|
| 12:06:33 | [4 / 4](./test-workspace/direct-1142/ui-stop-20261229-120353/overlap/interrupt-14.png) | 四个不同请求均在执行，首次共同运行 3.241 秒。 |
| 12:06:34 | [3 / 4](./test-workspace/direct-1142/ui-stop-20261229-120353/overlap/interrupt-18.png) | 只停止货单代理。橙色「已停止」进入休眠池，另三路继续执行。 |
| 12:06:36 | [4 / 4](./test-workspace/direct-1142/ui-stop-20261229-120353/overlap/wake-25.png) | 同一货单代理显示「已唤醒」，请求和运行 ID 均已更新。 |
| 12:06:40 | [0 / 4](./test-workspace/direct-1142/ui-stop-20261229-120353/overlap/interrupt-46.png) | 主会话完成，三个子代理休眠。[点击查看详情](./test-workspace/direct-1142/ui-stop-20261229-120353/overlap/detail.png)可核对实际工作目录。 |

[10 次面板采样](./test-workspace/direct-1142/ui-stop-20261229-120353/overlap/interrupt.jsonl)中异常数均为 0。对照 [MCP 时间线](./test-workspace/direct-1142/ui-stop-20261229-120353/overlap/timeline.jsonl)时注意其使用 UTC。主会话和另两个子代理各自只有一个回合，均跨过停止和唤醒时刻。货单续做按原要求重列 48 天，期末库存为 2436。主会话未消费子代理完成通知。

### 后续清理

只清理已确认属于 Codex 且已结束的目标。先核对 `dsh_list_sessions`、`dsh_list_watches` 和目标请求的回执，备份工作区索引及会话文件。当前插件没有归档工具，在 DSH 侧栏右键主会话选择「归档会话」。可在 DSH 筛选已归档会话查看，需要时再恢复。归档不会删除测试目录或历史登记文件。面板归零不代表所有历史回执都已确认。

## 代码入口与实现约束

| 位置 | 责任与约束 |
|---|---|
| [package.json](./package.json)、[client.js](./client.js) | 本地包名 `@local/dsh-agent-plugin` 与 DSH 加载名一致。`./client` 导出前端，宿主提供 React。通过 `sidebar.panellist` 和 `main` 注册同一个面板 ID `dsh-agent-monitor`。没有额外前端构建步骤。 |
| [index.js](./index.js)、[lib/dashboard.js](./lib/dashboard.js) | `startAgentBridge` 调用 `registerDashboard`。宿主 `connection.fetch` 注册只读 `GET /api/dsh-agent-monitor`。页面使用同源认证，不向前端传 MCP 令牌。请求完成后，活跃时约 1 秒、空闲时约 3 秒再刷新，手动刷新会取消旧请求。 |
| [lib/direct.js](./lib/direct.js)、[lib/trial/quiet.mjs](./lib/trial/quiet.mjs) | 新建原生子代理使用 `startActivation` 和 `delivery: "caller"`，按首消息 ID 及发送者关联。续接按父实例、子会话、请求及运行记录识别通知。成功移出匹配的完成通知时回执为 `suppressed`。遇到混合输入等无法确认的情况保留通知。 |
| [lib/monitor.js](./lib/monitor.js)、[lib/interactions.js](./lib/interactions.js) | 在发现文件旁的 `.events.json` 文件记录监听、待确认回执和 `direct` 父子映射。映射用于续接，仍须核对原生父子关系和 Codex 归属。面板不确认事件、不答复授权。查询失败时应区分部分数据缺失、连接中断和确实没有任务。 |
| [lib/trial/controller.mjs](./lib/trial/controller.mjs)、[lib/trial/worker.mjs](./lib/trial/worker.mjs) | 独立事项 Agent 使用 SQLite 账本。默认目录 `~/.dsh/dsh-agent-trial/ws<项目哈希>/home/trial.sqlite`，可由 `DSH_AGENT_TRIAL_DATA` 指定根目录。面板只读打开，按事项取最近一批任务，避免恢复后重复展示。 |
| [mcp-server.mjs](./mcp-server.mjs)、[lib/models.js](./lib/models.js)、[lib/session-title.js](./lib/session-title.js) | MCP 工具、模型配置与核验、新建普通会话的 `GPT · ` 标题前缀。继续已有会话时不改名。 |

## 统计与数据口径

- **来源识别**以 MCP 初始化时的 `clientInfo.name === 'codex-mcp-client'` 标记派发。普通会话按当前轮真实用户消息的 `source.rpcId` 为 `dsh-agent-codex-<UUID v4>` 或该来源尚未写入消息的排队请求识别。事项仅显示 `run.codexClient === true` 的批次。手工续聊、普通监听和未登记的旧记录均隐藏。升级时要同时加载新版 DSH 插件和 MCP 服务。客户端名称用于展示筛选，不用于鉴权。
- **旧版测试记录**在插件加载时读取 `<discoveryFile>.history.json`，默认位于 `~/.dsh/dsh-agent-plugin.json.history.json`。本机曾补登 4 条，归档后仍执行归档过滤。文件只存会话 ID 到旧版请求 ID 的映射。最近一轮必须匹配且成功完成，登记不延伸至子会话或后续回合。标题不参与判断。
- **原生子 Agent**从主会话的 `subagentCatalog` 递归读取。连续 Codex 委派期间有 `subagent/catalog` 创建证据的子项可跨轮复用，手动回合会清空之前的归属。按会话 ID 去重，以 `parentId` 关联父会话，排除归档、手动接管和外部执行。路由跟随父会话分组，详情仅在自身缺少工作目录时沿用父会话目录。主会话和子会话各自计数。
- **项目分组**由后端从每条记录的 `cwd` 向上寻找最近含 `.git` 目录或文件的项目根目录，作为 `projectRoot` 返回。未找到时沿用 `cwd`。前端按 `projectRoot` 分组，任务详情展示原始 `cwd`。
- **状态**优先识别等待输入和授权，再看运行状态及最近回合结果。可恢复子会话和事项任务成功后归入休眠。顶部已完成包含最近一轮成功的休眠 Agent，列表只展示一次。数字反映每个 Agent 最近一轮的结果，不能用作累计完成任务数。
- **模型**优先取当前回合的 `llm/stream` 或 `request/header`，没有实际请求记录时标注配置值。选定等级只代表 DSH 请求参数。事项取 `job.actual` 或批次配置。
- **上下文**使用 DSH 的 `contextPressure`。分子优先 `projectedTokens`，缺失时取 `pressureTokens`，除以 `contextWindow` 后四舍五入到整数百分比，最高显示 100%。缺数据时详情显示「—」，休眠池标注「上下文未知」。累计消耗不参与计算。
- **提醒**在面板打开时根据快照生成。卡片视图用提示条，路由视图用事件记录。刷新之间结束的任务可以根据起止时间补记，无法保证捕获每个中间状态。

## 接手验证与故障排查

在 Windows PowerShell 中运行。本机使用 Node.js `26.15.0`。完整自动化测试为 **43/43 通过**，其中[监控专项](./tests/dashboard.test.mjs) 8 项。覆盖主动停止与其他中断的区分、经过等待状态的唤醒、手动接管、20 个模拟子代理去重及上下文等场景。[直接调度测试](./tests/direct.test.mjs)覆盖请求匹配与停止保护。

```powershell
Set-Location -LiteralPath 'E:\dsh workspace\codex-to-dsh-agent-plugin'
git status --short
node --check client.js
node --check lib/dashboard.js
node --check lib/direct.js
node --check mcp-server.mjs
node --test tests/dashboard.test.mjs
node --test
git diff --check
Get-Item -LiteralPath "$HOME/.dsh/profiles/desktop/node_modules/@local/dsh-agent-plugin" | Select-Object Target
```

本机保留了两轮只读复测的数据。以下命令只校验已保存的回执和事件，不下发新任务。第一轮用 `verify-stop.mjs` 检查停止时的并发，第二轮用 `verify.mjs` 追加唤醒后的时序检查。目录中的 `check.mjs` 是真实派发脚本，内含已归档的测试 ID，不要当作离线检查运行。

```powershell
$run = 'test-workspace/direct-1142/ui-stop-20261229-120353'
Push-Location -LiteralPath $run
try { node verify-stop.mjs } finally { Pop-Location }
Push-Location -LiteralPath "$run/overlap"
try { node verify.mjs } finally { Pop-Location }
```

| 现象 | 处理 |
|---|---|
| 面板有入口，Codex 工具列表却缺少停止或创建代理 | DSH 插件热加载与 MCP 工具发现分开处理。核对客户端指向本项目的 `mcp-server.mjs`，重新建立 stdio 连接并完成 `initialize`、`notifications/initialized` 和 `tools/list`。本次用新连接调用正式插件，原连接能读取和确认回执，未验证原工具菜单自动刷新。 |
| 面板为空或计数不全 | 先排除归档和手动接管，再检查连接中断提示、部分数据缺失、当前回合来源和工作目录。不要通过改标题绕过筛选。 |
| 子代理尚未休眠或并发已满 | 用原请求等最终回执，重新读取 `dsh_list_agents`，确认目标已休眠且有空位。界面动画和实际容量可能相差一次轮询。 |
| 停止请求被拒绝或停止时任务刚好完成 | 检查目标的当前请求与最终回执。若原请求已经完成，保留其结果，不对同一会话后续请求重试停止。 |
| 续接回执出现 `notification: "unconfirmed"` | 对照父会话的收件箱事件、用户输入和回合数，检查是否混入其他消息。仅凭子任务成功不能证明主会话未受影响。 |

## 本机加载注意事项

- 实际目录联接指向当前仓库。桌面配置曾保留旧的 `link:` 路径，重新安装或更新依赖前先核对实际联接和 [安装指南](./INSTALL.md)。根目录 `cordis.patch.yml` 是空插入项，本机实际注册还依赖桌面 profile 中的 `cordis.patch.yml`。仅切换插件开关可能没有重新加载后端。
- 更新前检查 `dsh_list_watches` 中带 `requestId` 的记录和实际运行状态。无在途请求时，备份将修改的源码和配置，并核对大小与 SHA-256。本机通过临时禁用桌面 profile 中的 `dsh-agent-plugin` 条目，确认插件卸载后恢复原条目实现热加载。发现并发配置变更时先核对差异。上次 DSH 开关操作曾自动移除桌面 `package.json` 中的连接器和 Forge 两项，已恢复并核验。操作后对比桌面 `package.json` 和 `cordis.patch.yml`，检查插件入口与 MCP 连接。不要打印含令牌的发现文件或覆盖其他配置变更。重启应用前需取得授权。
- 备份位于工作区根目录 `.backup`。`20261229-003901` 和 `20261229-004903` 对应前置修复，`20261229-005719` 对应模型功能，`20261229-011322` 对应标题前缀，`20261229-013600` 对应内嵌面板及桌面配置，`20261229-015109` 对应早期文档修改。
- 本轮备份按操作区分，`20261229-030559` 为路由版，`20261229-114226` 为独立调度，`20261229-120353` 为停止与唤醒显示修复，`20261229-121017` 为归档前的索引及会话，`20261229-121256` 为本次交接文档更新前的版本。桌面热加载后已核对两份配置哈希一致，未重启应用。
- 验收链接指向本机工作树内的 `test-workspace`。截图包含桌面侧栏信息，回执、会话备份和本地配置可能包含私有数据，不随代码公开。

## 验证边界与后续建议

仅验证了本机桌面端原生可续接子代理的受控任务。没有验证人工与代理混合插入消息、原生主动通信、执行中热加载、宿主崩溃恢复、新机器安装和完整重启后的入口持久性。20 个子代理只做了模拟数据测试。

1. 继续测试真实授权等待及快速结束。空闲快照最长缓存 60 秒，重点检查子会话结束后状态是否及时更新。使用隔离数据，避免直接启动大量付费任务。
2. 补齐独立事项 Agent 的上下文和耗时。当前账本缺少可靠读数，界面显示「—」。同时核对桌面端与事项进程读取的数据目录是否一致。
3. 验证深色主题、长路径、窄窗口和大量历史记录滚动。确认 DSH 侧栏扩展能力后再评估数字角标。每次改 UI 后实际运行并截图。
4. 发布前检查未跟踪源码、测试和截图，评估三项必填参数对旧客户端的影响。版本号、提交、推送和发布尚未决定。
