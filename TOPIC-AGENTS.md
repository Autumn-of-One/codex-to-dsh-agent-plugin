# 事项 Agent（旧事项兼容）

> **这是旧接口的兼容说明，不是 Codex 的现行委派入口。** 用户授权内所有DSH可做工作必须委派，独立且无写入冲突必须并行，主会话忙时使用空闲子代理。Codex 负责规划、分派、控制范围、集成、复核和验收。每项目按实际绝对工作目录先用 `dsh_list_sessions` 和 `dsh_list_agents` 核实归属，跨对话复用主会话；小任务直接交主会话，子代理由 Codex 独立调度并复用。只有主会话缺失、已归档或已被手动接管，才用 `dsh_create_test_session` 携首任务新建；主会话忙时不得重复创建。完整规则见 [桌面独立调度流程](./README.md#桌面独立调度流程)。

> **旧事项边界。** Codex 调用 `dsh_delegate` 派发新任务会被拒绝，`dsh_topics`、`dsh_trial_status`、`dsh_trial_review` 仍可供 Codex 查询、核对和审阅历史；其他客户端可继续旧流程。旧事项不会自动挂接到新的主会话、子代理或调度记录，历史账本和记录保留。

本页旧事项流程不使用现行桌面调度的 `team` 接管档案、`duty`/`replaces`、`schedulerId` 占用检查、30 秒监管巡检或 `dsh_review_progress`，也不会从 `team.model` 自动沿用模型。旧事项继续使用自己的账本和 `dsh_delegate` 参数；现行桌面调度的模型与压缩流规则见[技术文档](./TECHNICAL.md)，不改变本页旧事项接口。

以下旧事项接口仅适用于继续兼容旧事项的客户端。每次调用 `dsh_delegate` 都要传用户选定的 `provider` 和 `model`，以及 Codex 根据任务分配的 `reasoningEffort`。当前独立宿主使用 magpie，支持 low、medium、high 与所选模型实际支持等级的交集。一个批次共享选择，不同等级请分批派发。模型或等级变化时使用新请求 ID。子会话首次启动和再次唤醒都检查实际调用，结果中查看每项的 `actual` 和 `verified`。未明确指定模型时先问用户，不沿用账本上次记录作为授权。

旧事项账本为每个项目保存独立的主题目录和 DSH 父子会话。SQLite 数据默认放在用户目录的 .dsh/dsh-agent-trial。此目录名沿用早期试用版以保留已建立的会话记录。可设置 DSH_AGENT_TRIAL_DATA 改用其他绝对目录。

## 旧事项使用方式（其他客户端）

其他客户端仍可按以下旧流程使用 `dsh_delegate`；Codex 不要按此段派发新任务。每次先调用 dsh_topics，传入项目根目录绝对路径。自然语言匹配现有事项名称、别名和约定。已有工作交给原事项，只有新责任才创建事项。之后调用 dsh_delegate 并提供新请求 ID、事项、任务和项目根目录。默认串行，最多 30 项排队。

edit 为 true 需要用户明确授权文件修改。只读任务省略或设为 false。对于确实相互独立的工作，可以为每个事项声明 independent 为 true，并给出全部读写文件的精确相对路径。并行批次最多三项，文件范围重叠的任务会串行。

## 中断恢复

断开或宿主异常退出后，先以原项目路径和请求 ID 调用 dsh_trial_status。检查子 Agent 状态、文件写入回执、备份和磁盘当前内容。只有完成核对后才用 dsh_trial_review 标记该请求已审阅；需要继续时，由仍使用旧接口的客户端把未完成部分用新请求 ID 派给原事项。工具不自动重放任务。

已有文件每个任务首次改动前会备份到工作区根目录 .backup/时间戳/原相对路径，并检查大小和 SHA-256。编辑器只能读写项目路径内普通文件，拦截符号链接和凭据文件。禁用 shell、终端和其他工具。Agent 报告完成后，Codex 仍须单独检查源码与测试。

## DSH 运行要求

首轮事项任务会创建独立的 dispatch 配置，保留原有会话和账本。实现读取用户目录下 .dsh/profiles/headless/cordis.patch.yml 中的服务配置，并启动 DSH 安装目录里的 headless 宿主。默认安装路径为 E:/Program Files/DSH，可通过 DSH_INSTALL_DIR 指定。宿主按本轮选择加载模型，按任务授权使用只读或 workspace-write 权限。

事项数据默认位于用户目录 .dsh/dsh-agent-trial。它与 DSH 原生会话文件分开保存。升级插件时保留此目录即可复用长期 Agent 和事项记录。
