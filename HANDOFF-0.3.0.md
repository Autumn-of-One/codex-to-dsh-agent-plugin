# 0.3.0 交接说明

## 验收结果

本版基于 `5bb57a8`。`npm test` 共 144 项通过。实测覆盖一个主会话与三个子会话，并用相同配置复测了主会话。5 个只读请求和随后两个开发请求均通过核验。两轮主会话没有新的 `request/header`，插件通过同一请求的普通 `llm/stream` 调用核对模型和思考等级。压缩调用和前一轮记录不能充当本轮证据。样本量有限，长期收益仍需后续积累。

## 接管与调度

本版本提供 27 个工具。热加载后需新开 MCP 连接以刷新工具列表。
1. 用 `dsh_resume({root})` 读取规则并核对实时团队。模型继承优先 `team.inheritableModel`，`team.model` 仅是执行记录，并以 `modelSource` 的 `user`/`inherited` 标明来源。
2. 多个独立任务用 `dsh_dispatch_batch`，多请求等待用 `dsh_wait_any`，查看完整统计与历史记录用 `dsh_status({root, detail: true})`。
3. 监管事件按 `eventId` 调用 `dsh_review_progress`。最终验收后再用 `dsh_ack_event` 确认，可附带 `quality` 记录通过、返工或接管。质量比率仅统计已反馈的请求。
4. 等待超时后用原 `requestId` 续等。遇到 `unknown` 或 `unverified`，先查原请求和实际产物。只有确认派发未受理且 `retrySafe` 为真时才重试。

## 下一轮验证

用实际项目跟踪每个任务的工具调用数和模型核验率，复核工具刷新与模型来源标记，并检查并发派发、等待诊断、监管复核、质量反馈及异常恢复路径。接口与变更细节见 [TECHNICAL.md](TECHNICAL.md)，使用说明见 [README.md](README.md)。
