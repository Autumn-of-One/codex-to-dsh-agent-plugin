# 事项 Agent

每次调用 `dsh_delegate` 都要传用户选定的 `provider` 和 `model`，以及 Codex 根据任务分配的 `reasoningEffort`。当前独立宿主使用 magpie，支持 low、medium、high 与所选模型实际支持等级的交集。一个批次共享选择，不同等级请分批派发。模型或等级变化时使用新请求 ID。子会话首次启动和再次唤醒都检查实际调用，结果中查看每项的 `actual` 和 `verified`。未明确指定模型时先问用户，不沿用账本上次记录作为授权。

事项 Agent 为每个项目保存独立的主题目录和 DSH 父子会话。SQLite 数据默认放在用户目录的 .dsh/dsh-agent-trial。此目录名沿用早期试用版以保留已建立的会话记录。可设置 DSH_AGENT_TRIAL_DATA 改用其他绝对目录。

## 使用方式

每次先调用 dsh_topics，传入项目根目录绝对路径。自然语言匹配现有事项名称、别名和约定。已有工作交给原事项，只有新责任才创建事项。之后调用 dsh_delegate 并提供新请求 ID、事项、任务和项目根目录。默认串行，最多 30 项排队。

edit 为 true 需要用户明确授权文件修改。只读任务省略或设为 false。对于确实相互独立的工作，可以为每个事项声明 independent 为 true，并给出全部读写文件的精确相对路径。并行批次最多三项，文件范围重叠的任务会串行。

## 中断恢复

断开或宿主异常退出后，先以原项目路径和请求 ID 调用 dsh_trial_status。检查子 Agent 状态、文件写入回执、备份和磁盘当前内容。只有完成核对后才用 dsh_trial_review 标记该请求已审阅，然后把未完成部分用新请求 ID 派给原事项。工具不自动重放任务。

已有文件每个任务首次改动前会备份到工作区根目录 .backup/时间戳/原相对路径，并检查大小和 SHA-256。编辑器只能读写项目路径内普通文件，拦截符号链接和凭据文件。禁用 shell、终端和其他工具。Agent 报告完成后，Codex 仍须单独检查源码与测试。

## DSH 运行要求

首轮事项任务会创建独立的 dispatch 配置，保留原有会话和账本。实现读取用户目录下 .dsh/profiles/headless/cordis.patch.yml 中的服务配置，并启动 DSH 安装目录里的 headless 宿主。默认安装路径为 E:/Program Files/DSH，可通过 DSH_INSTALL_DIR 指定。宿主按本轮选择加载模型，按任务授权使用只读或 workspace-write 权限。

事项数据默认位于用户目录 .dsh/dsh-agent-trial。它与 DSH 原生会话文件分开保存。升级插件时保留此目录即可复用长期 Agent 和事项记录。
