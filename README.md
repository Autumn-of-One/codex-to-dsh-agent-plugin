# codex-to-dsh-agent-plugin

让 Codex 在本机调用 DeepSeek Harness（DSH）桌面端。你可以在 Codex 里指定一个已有的 DSH 会话，交给它一项任务，在 DSH 窗口里观察执行过程，再由 Codex 读取回复、核对成果并决定下一步。

例如，你可以让 Codex 先写验收条件，交给 DSH 查找测试失败的原因。DSH 返回分析后，Codex 可以对照源码复核，在你授权的范围内继续派发修复任务。每一轮都能沿用同一个 DSH 会话和上下文。

**已安装的用户**可以直接跳到[第一次使用](#第一次使用)。新用户请先完成 DSH 和 Codex 两端的配置。

## 功能与边界

| 你想做什么 | 插件如何支持 |
| --- | --- |
| 找到目标会话 | 列出标题、工作目录、会话 ID、运行状态和更新时间。排除已归档会话，并检查未分组会话的父会话和来源 |
| 了解已有工作 | 读取最近的会话事件，也可以监听一轮已经开始的任务 |
| 下发任务 | 向指定会话发送文字指令。正在执行其他任务时，新指令按队列提交 |
| 连续协作 | 用请求 ID 匹配本轮结果。Codex 核对回复后可继续下发下一轮 |
| 等待长任务 | 由 DSH 的回合结束事件触发结果处理。默认等待 12 小时，允许单次缩短 |
| 断线后补收 | 本机保存监听记录和未确认的结果。重连后可按会话或请求查找 |
| 单独做测试 | 在指定工作目录创建新会话并立即发送第一条任务 |

**使用前请了解以下限制。**

- 已有会话沿用 DSH 中的模型、思考强度、工作模式和权限。需要指定这些设置时，先在 DSH 桌面端选好。当前工具没有模型目录或模式切换接口。
- 新建测试会话只隔离对话上下文。它可以在指定目录内操作文件。请使用专用测试目录，按需限制 DSH 的实际权限。
- 插件负责传递任务和结果。是否验收通过、是否继续派发由 Codex 根据你的要求判断。Codex 回合结束后，插件不能主动唤醒该对话。
- 停止监听、等待超时或关闭 Codex 都不会向 DSH 发出取消任务的指令。需要中止执行时，请在 DSH 中操作。

## 安装

以下步骤适用于 Windows、PowerShell 和 DSH 桌面端的 `desktop` 配置。示例假定 Codex 与 DSH 在同一台电脑、同一用户下运行。其他平台和自定义配置目录需要自行调整路径。

### 1. 检查环境并获取源码

需要 Git、Node.js、支持 MCP 的 Codex，以及可以正常对话的 DSH 桌面端。以下步骤在 Node.js 26 环境下验证过。项目使用 Node.js 内置模块，无需安装第三方 npm 依赖。

在准备存放项目的父目录打开 PowerShell，执行以下命令。后续命令沿用这个窗口。

```powershell
git --version
node --version
git clone https://github.com/Autumn-of-One/codex-to-dsh-agent-plugin.git
Set-Location -LiteralPath .\codex-to-dsh-agent-plugin
$repo = (Get-Location).Path
node --test
```

测试通过后再继续。若已有本地仓库，进入仓库根目录并设置 `$repo` 即可。

### 2. 将插件接入 DSH 桌面端

先启动一次 DSH，让它初始化桌面配置。确认没有任务正在运行后，从应用菜单退出 DSH。下面的命令会备份桌面配置并创建一个目录联接（Junction），让 DSH 加载当前仓库中的源码。

```powershell
$desktop = Join-Path $HOME '.dsh\profiles\desktop'
$patch = Join-Path $desktop 'cordis.patch.yml'
$local = Join-Path $desktop 'node_modules\@local'
$link = Join-Path $local 'dsh-agent-plugin'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if (!(Test-Path -LiteralPath $patch -PathType Leaf)) { throw '请先确认 DSH 桌面配置路径' }
if (Test-Path -LiteralPath $link) { throw '插件路径已存在，请先检查现有目录或联接' }
Copy-Item -LiteralPath $patch -Destination "$patch.bak-$stamp" -ErrorAction Stop
if (!(Test-Path -LiteralPath $local)) { New-Item -ItemType Directory -Path $local | Out-Null }
New-Item -ItemType Junction -Path $link -Target $repo
Get-Item -LiteralPath $link | Select-Object LinkType, Target
```

打开 `$patch` 指向的 **DSH 桌面配置文件**，在顶层列表末尾追加下面一项。若已存在同名条目，核对并更新原条目，避免重复加载。仓库根目录的 `cordis.patch.yml` 仅包含空插入项，请保留宿主原配置。

```yaml
- insert:
    - id: dsh-agent-plugin
      name: "@local/dsh-agent-plugin"
      config:
        approved: true
        port: 47839
        portFallback: true
```

`approved: true` 表示允许该插件读取会话并提交任务。请先审阅源码，确认信任当前仓库。重新启动 DSH 后执行以下检查，避免打印包含访问令牌的完整文件。

```powershell
$discovery = Join-Path $HOME '.dsh\dsh-agent-plugin.json'
Get-Content -LiteralPath $discovery -Raw | ConvertFrom-Json |
    Select-Object host, port, pid, startedAt
```

正常情况下会看到本机回环地址、实际端口、进程 ID 和启动时间。若文件来自旧进程，以后面的会话列表测试为准。

### 3. 在 Codex 注册 MCP 服务

先获取这台电脑上的两个绝对路径。已有 Codex 配置时先备份。

```powershell
$node = (Get-Command node.exe).Source
$server = Join-Path $repo 'mcp-server.mjs'
$node
$server
$config = Join-Path $HOME '.codex\config.toml'
if (Test-Path -LiteralPath $config) {
    Copy-Item -LiteralPath $config -Destination "$config.bak-$stamp" -ErrorAction Stop
}
```

打开 `~/.codex/config.toml`，添加以下配置。**将两条示例路径替换为上一步输出的值**。若已有 `[mcp_servers.dsh_agent]`，直接更新该节。TOML 单引号字符串可直接使用 Windows 反斜杠。

```toml
[mcp_servers.dsh_agent]
command = 'C:\Program Files\nodejs\node.exe'
args = ['C:\Projects\codex-to-dsh-agent-plugin\mcp-server.mjs']
tool_timeout_sec = 43800
```

保存后重新启动 Codex 或重新加载 MCP 服务。DSH 应保持运行。可先在项目目录手动检查工具清单。

```powershell
'{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | & $node $server
```

应返回 10 个工具。此命令只验证 MCP 服务可以启动，下一步再检查 DSH 连接。

## 第一次使用

在 Codex 中按顺序发送以下提示词。日常使用无需手写接口请求。

**第一步，确认连接。**

> 使用 dsh_agent 列出未归档的 DSH 会话，显示标题、工作目录、会话 ID 和运行状态。先不要发送任何任务。

如果返回空列表，先在 DSH 桌面端创建一个会话，选好工作区、模型和模式，发送一条消息后再试。若有多个同名会话，用会话 ID 指定目标。

**第二步，验证一次往返。**

> 使用刚才选定的 DSH 会话，只让它回复 DSH_READY，不调用工具、不修改文件。等待完成，核对实际回复，确认事件后向我汇报。

**第三步，验证多轮协作。**

> 在同一会话进行 3 轮文字测试。每轮只回复对应的 R1_OK、R2_OK、R3_OK。收到并核对上一轮后再发下一轮。任一轮失败就停止，最后列出每轮结果。

**接手已经开始的任务。**

> 监听指定的 DSH 会话，不追加指令。等当前任务结束后，读取回复和相关测试结果，按我的验收条件检查。若缺少证据，列出待确认项。

**委派实际工作。**

> 先确认 DSH 会话的工作目录与本项目一致。让它只读分析失败测试，给出复现步骤和可能原因。你独立复核后再向我汇报，未经确认不要改文件。

提示词中的只读要求用于约束任务内容。需要强制限制写入时，还要在 DSH 或操作系统中设置相应权限。

## 工具参考

三个名称各有用途。克隆仓库时使用 `codex-to-dsh-agent-plugin`，DSH 通过 `@local/dsh-agent-plugin` 加载插件，Codex 通过 `dsh_agent` 调用 MCP 服务。升级时保留后两个标识即可。

表中带 `?` 的参数可省略。路径使用绝对路径，时间单位为秒。

| MCP 工具 | 参数 | 用途 |
| --- | --- | --- |
| `dsh_list_sessions` | 无 | 返回会话列表，`running` 表示是否正在运行 |
| `dsh_read_session` | `sessionId`, `limit?` | 读取最近 1～100 条事件，默认 20 条。事件数与对话轮数不同 |
| `dsh_send_task` | `sessionId`, `task`, `timeoutSec?` | 排队发送任务，等待中途请求或回合结束 |
| `dsh_respond` | `sessionId`, `eventId`, `answers?`, `decision?` | 回答原生提问、处理单次授权或交回桌面 |
| `dsh_create_test_session` | `cwd`, `task`, `timeoutSec?` | 创建测试会话并立即执行任务 |
| `dsh_watch_session` | `sessionId` | 持续监听当前未完成回合和后续回合 |
| `dsh_wait_event` | `sessionId?`, `requestId?`, `timeoutSec?` | 等待匹配的未确认结果，建议指定请求或会话 |
| `dsh_get_events` | `sessionId?`, `requestId?` | 立即列出已保存、尚未确认的结果 |
| `dsh_ack_event` | `eventId` | 确认已审阅的结果，从待确认列表移除 |
| `dsh_list_watches` | 无 | 查看仍在监听的任务、持续监听和读取错误 |
| `dsh_unwatch_session` | `sessionId`, `requestId?` | 省略请求 ID 时停止该会话的持续监听，指定时移除对应任务监听 |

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
| Codex 找不到工具 | 检查 Node.js 和 `mcp-server.mjs` 的绝对路径，运行上面的 `tools/list` 示例，重新加载 Codex |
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

测试通过后重启 DSH，重新加载 Codex 的 MCP 服务，按“第一次使用”验证。停用时可移除自己添加的 DSH 插件条目和 Codex 服务条目，再重启两端。保留源码和未处理的事件，直到确认不再需要。

| 文件 | 职责 |
| --- | --- |
| [index.js](./index.js) | DSH 宿主入口、会话操作和本机 HTTP 服务 |
| [mcp-server.mjs](./mcp-server.mjs) | MCP 工具声明与请求转发 |
| [lib/monitor.js](./lib/monitor.js) | 回合匹配、事件持久化和确认 |
| [lib/timeout.js](./lib/timeout.js) | 统一等待上限 |
| [lib/discovery.js](./lib/discovery.js) | 写入和清理连接信息 |
| [tests](./tests) | 宿主接口、消息匹配、重启恢复与超时测试 |
