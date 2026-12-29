# Codex to DSH Agent Plugin 技术文档

[返回首页](./README.md) · [安装指南](./INSTALL.md) · [工具参考](#工具参考) · [配置与运行机制](#配置与运行机制) · [常见问题](#常见问题)

## 工具参考

事项 Agent 工具按项目绝对路径保存独立的长期 DSH 父子会话，详见 [事项 Agent 使用说明](./TOPIC-AGENTS.md)。

三个名称各有用途。克隆仓库时使用 `codex-to-dsh-agent-plugin`，DSH 通过 `@local/dsh-agent-plugin` 加载插件，Codex 通过 `dsh_agent` 调用 MCP 服务。升级时保留后两个标识即可。

表中带 `?` 的参数可省略。路径使用绝对路径，时间单位为秒。

| MCP 工具 | 参数 | 用途 |
| --- | --- | --- |
| `dsh_list_sessions` | 无 | 返回会话列表，`running` 表示是否正在运行 |
| `dsh_read_session` | `sessionId`, `limit?`, `beforeSeq?` | 每页 1～100 条事件，默认 20 条，按序号向前翻页 |
| `dsh_list_models` | 无 | 列出模型及可用思考等级，查询失败的条目见 unavailable |
| `dsh_get_session_config` | `sessionId` | 查看 selected 当前选择及 lastRequest 最近实际请求 |
| `dsh_set_session_config` | `sessionId`, `provider`, `model`, `reasoningEffort` | 只设置指定空闲会话 |
| `dsh_send_task` | `sessionId`, `task`, `provider`, `model`, `reasoningEffort`, `timeoutSec?`, `readOnlyRoot?` | 向空闲会话派发，等待中途请求或回合结束 |
| `dsh_respond` | `sessionId`, `eventId`, `answers?`, `decision?` | 回答原生提问、处理单次授权或交回桌面 |
| `dsh_create_test_session` | `cwd`, `task`, `provider`, `model`, `reasoningEffort`, `timeoutSec?`, `title?`, `readOnlyRoot?` | 模型校验通过后创建并派发 |
| `dsh_watch_session` | `sessionId` | 持续监听当前未完成回合和后续回合 |
| `dsh_wait_event` | `sessionId?`, `requestId?`, `timeoutSec?` | 等待匹配的未确认结果，建议指定请求或会话 |
| `dsh_get_events` | `sessionId?`, `requestId?` | 列出当前待答请求和未确认的最终结果 |
| `dsh_ack_event` | `eventId` | 确认已审阅的结果，从待确认列表移除 |
| `dsh_list_watches` | 无 | 查看仍在监听的任务、持续监听和读取错误 |
| `dsh_unwatch_session` | `sessionId`, `requestId?` | 省略请求 ID 时停止该会话的持续监听，指定时移除对应任务监听 |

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

交互请求仅在当前 DSH 进程中有效。两分钟内无人回答、停止相关监听或插件正常关闭时，插件将请求交给后续处理器。DSH 自身可能提前取消或超时。升级后请重新加载 Codex 的 MCP 服务，让新工具可用。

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
| `timeout` | 检查 `errors`，根据原请求 ID 继续等待。等待超时时 `ok` 也可能为真 |
| 客户端断开或未取得请求 ID | 重连后按会话检查 `dsh_get_events`、`dsh_list_watches` 和近期消息，确认原任务是否已提交 |

审阅完成功或失败事件后，调用 `dsh_ack_event`。未确认的事件可能在下次等待时再次返回。

```json
{ "eventId": "<已审阅结果的 eventId>" }
```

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

正常安装时，插件在任务提交后检查一次状态，随后由 DSH 的 `turn/end` 事件触发读取。启动时对已保存的监听执行一次恢复。没有每 3 秒一次的周期补查。如果启动时 DSH 服务尚未就绪，或漏掉结束事件，请按下方排障步骤核查。

| 配置项 | 默认值或示例 | 说明 |
| --- | --- | --- |
| DSH `approved` | `true` | 必须显式启用，缺少批准时插件拒绝启动 |
| DSH `port` | `47839` | 只监听 IPv4 回环地址，不能通过修改 host 开放给其他机器 |
| DSH `portFallback` | `true` | 端口占用时顺序尝试后续 20 个端口，设为 `false` 可关闭 |
| DSH `discoveryFile` | `~/.dsh/dsh-agent-plugin.json` | 连接信息文件。自定义时请指定绝对路径 |
| MCP `DSH_AGENT_PLUGIN_FILE` | 同上 | 自定义连接信息文件时，MCP 进程的这个环境变量必须指向同一文件 |
| 工具 `timeoutSec` | `43200` | 发送、创建测试会话和等待事件均支持 1～43200 秒。提前完成会立即返回 |
| HTTP 等待预算 | 工具等待时间加 300 秒 | 长任务默认最多 12 小时 5 分钟 |
| Codex `tool_timeout_sec` | 建议 `43800` | 给外层工具调用留出余量，配置在 Codex 的服务条目中 |

12 小时是一次等待的上限。模拟时钟测试覆盖了这一边界，真实会话测试验证了单次请求可以超过 300 秒。尚未进行完整的 12 小时连续连接实测。

### 文件与隐私

- 连接信息文件包含访问令牌。不要上传、公开打印或复制到 README、日志和问题报告中。
- 事件文件在连接信息文件路径后追加 `.events.json`，默认文件名为 `dsh-agent-plugin.json.events.json`。其中可能包含待确认的任务回复。请限制文件访问权限，审阅后及时确认事件。
- 提交任务前核对工作目录、会话身份和权限。插件将你提供的任务交给 DSH，模型调用和工具执行遵循 DSH 当前配置。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| Codex 找不到工具 | 检查 Node.js 和 `mcp-server.mjs` 的绝对路径，运行[安装指南](./INSTALL.md)中的 `tools/list` 示例，重新加载 Codex |
| 工具存在但连接失败 | 检查 DSH 是否已启动，目录联接是否指向仓库根目录，桌面配置是否启用插件，两端是否读取同一连接文件 |
| 会话列表与侧栏不同 | 检查是否已归档、是否为子会话。未分组且无法读取来源的会话可能被过滤 |
| DSH 已结束但没收到结果 | 先查未确认事件，再查监听错误和会话历史。若出现 `readSession` 未就绪错误，等 DSH 启动完成后核对历史，再为后续回合建立监听 |
| 同一结果反复出现 | 按 `eventId` 确认已处理事件。仅停止监听不会清除历史结果 |
| 任务提前超时 | 检查本次 `timeoutSec`、Codex 的 `tool_timeout_sec` 和当前加载的服务版本。先确认原任务状态再决定是否重试 |
| 移动目录后失效 | 同时检查 DSH 的目录联接和 Codex 的 `args`，两者都需要指向新位置 |

## 更新与测试

更新前确认没有重要任务执行，退出 DSH，在仓库根目录运行以下命令。若有本地改动，先妥善保留。

```powershell
git status --short
git pull --ff-only
node --test
```

测试通过后重启 DSH，重新加载 Codex 的 MCP 服务，按[安装指南](./INSTALL.md)验证连接。停用时可移除自己添加的 DSH 插件条目和 Codex 服务条目，再重启两端。保留源码和未处理的事件，直到确认不再需要。

## 源码导航

| 文件 | 职责 |
| --- | --- |
| [index.js](./index.js) | DSH 宿主入口、会话操作和本机 HTTP 服务 |
| [mcp-server.mjs](./mcp-server.mjs) | MCP 工具声明与请求转发 |
| [lib/monitor.js](./lib/monitor.js) | 回合匹配、事件持久化和确认 |
| [lib/interactions.js](./lib/interactions.js) | 原生提问、单次授权和超时交接 |
| [lib/timeout.js](./lib/timeout.js) | 统一等待上限 |
| [lib/discovery.js](./lib/discovery.js) | 写入和清理连接信息 |
| [tests](./tests) | 宿主接口、消息匹配、重启恢复与超时测试 |
