# DSH 插件安装指南

以下步骤适用于 Windows、PowerShell 和 DSH 桌面端的 `desktop` 配置。示例假定 Codex 与 DSH 在同一台电脑、同一用户下运行。其他平台和自定义配置目录需要自行调整路径。

## 1. 检查环境并获取源码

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

## 2. 将插件接入 DSH 桌面端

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

## 3. 在 Codex 注册 MCP 服务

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

保存后必须让 Codex 新建到本项目的 stdio 连接：退出并重启 Codex，或重新连接/重载该 MCP 服务。只有新的 stdio 连接会在 `initialize` 时读取当前工具说明和委派规则；仅保存配置或热加载 DSH 插件不会刷新旧连接的 MCP 工具清单和初始化规则。DSH 应保持运行。可先在项目目录手动检查工具清单，这会启动一个独立的新 stdio 进程。

```powershell
'{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | & $node $server
```

当前版本应返回 23 个工具，包括 `dsh_resume`、`dsh_health`、 `dsh_list_models`、`dsh_list_agents`、`dsh_create_agent`、`dsh_send_task`、`dsh_create_test_session` 及旧事项兼容工具 `dsh_delegate`。上面的一次性检查不会刷新 Codex 已打开的连接。接着在 Codex 的新连接中调用 `dsh_list_sessions` 列出未归档会话，确认 DSH 连接正常。

获授权项目默认优先由 DSH 执行具体实现、修复、测试、文档和独立审查，Codex 控制范围、集成、复核和验收；路由、简报和并行规则见 [README 的桌面独立调度流程](./README.md#桌面独立调度流程)。Codex 的新派发使用项目主会话，或使用由 Codex 独立调度的子代理；调用 `dsh_delegate` 派发新任务会被拒绝，旧事项不会自动挂接到新主会话或子代理。

`dsh_topics`、`dsh_delegate`、`dsh_trial_status`、`dsh_trial_review` 仅保留旧事项兼容，使用独立 DSH headless profile，不改变桌面插件配置。默认事项数据库位于用户目录 `.dsh/dsh-agent-trial`，保留该目录可查询、审阅原事项和子会话；其他客户端可继续旧流程，升级不要删除。详见 [事项 Agent 兼容说明](./TOPIC-AGENTS.md)。
