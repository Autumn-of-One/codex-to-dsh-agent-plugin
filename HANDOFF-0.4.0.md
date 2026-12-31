# 0.4.0 交接说明

本说明面向从 0.3.0 升级的使用者。接口细节见[技术文档](./TECHNICAL.md)，日常使用见[使用说明](./README.md)。

## 从 0.3.0 升级的变化

- **精简增量状态。** `dsh_status({root, requestIds?, since?, includeHistory?, detail?})` 默认只返回精简结果。首次响应取 `cursor`，以同一查询范围把它作为 `since` 传入，后续只返回改变的数组行与 `removed`；无变化时返回 `unchanged: true`。最多保留 128 个快照；无效、过期或跨范围游标会回退完整视图。旧调度者的已结束记录和未确认终态事件分别计入 `historicalFinished` 与 `historicalEvents`，可用 `includeHistory` 或点名 `requestIds` 查询；`detail: true` 仅用于历史或质量复盘。
- **受控纠偏。** `dsh_review_progress` 的 `correct` 可带 `instruction`（最多 2000 字符），由原生下一步注入并保留原授权，状态为 `queued`、`received` 或 `expired`；不带时只记录纠偏。监管事件仍不可用 `dsh_ack_event` 确认。
- **质量反馈。** `dsh_ack_event` 可带 `quality.outcome`：`accepted`、`rework`、`takeover`、`assisted`、`superseded`、`cancelled`。基础通过率分母为 `accepted+rework+takeover`；指标区分只读与写入、首次写入与后续进度，按任务类型和思考等级交叉汇总，只统计已反馈结果。
- **等待与停止。** `dsh_wait_any` 未传 `timeoutSec` 时默认 120 秒，正常以 60–180 秒短等待并用原 `requestIds` 续等。停止返回 `already_completed` 时，`stopped` 与 `retrySafe` 均为 `false`，应保留原请求并核对终态，不能借此重发。
- **回归修复。** 修正同一路径以相对与绝对形式出现时的重复计数，以及复核后立即重复告警。

## 如何升级和验证

1. 备份插件源码、DSH 与 MCP 配置和待处理事件，不覆盖已有原始备份。暂停新派发；对在途请求先用原 `requestId` 等待或核对现场。
2. 优先在 DSH 空闲时热加载 0.4.0（本版实测未重启 DSH）；热加载不可用时，才在获准的维护窗口重启 DSH。完成后重启 Codex 或重连 `dsh_agent` MCP 服务，让新 stdio 连接重新初始化。保存配置或热加载 DSH 插件不会刷新旧连接的工具清单与规则。步骤见[更新与测试](./TECHNICAL.md#更新与测试)和[安装指南](./INSTALL.md)。
3. 在仓库根目录运行 `npm test`，期望 174 项通过。新连接上确认 `dsh_health` 返回 `0.4.0`，`tools/list` 有 27 个工具，且 `dsh_wait_any` 的默认等待为 120 秒。
4. 用测试目录做冒烟验证：调用 `dsh_status` 两次（第二次传首次 `cursor` 作 `since`），无变化应返回 `unchanged: true`；分别覆盖只读核验与单文件写入并独立检查产物；按 `eventId` 审阅监管事件，确认最终回执后才用 `dsh_ack_event` 反馈质量。只测必要路径，不用真实业务数据验证写入。

## 实测数据及限制

- 本版验收时 `npm test` 174 项全部通过。
- 离线回放 34 个历史请求：19 个只读请求均无写入记录；15 个写任务中 11 个有成功写入证据（10 个各涉及 1 个文件，1 个涉及 2 个文件），其余 4 个未见成功写入证据。回放未改动原数据，也未重跑完整项目。
- 实机 4 个并行任务均 `verified` 且 `accepted`，覆盖只读核验、单文件写入、回复核验，以及重复读取触发监管后的纠偏：拒绝错误 ACK，注入随机码并确认 `received`。四项写计数复核为写入任务 1、只读任务各 0；结束后 `pending` 和 `waiting` 均为 0。迟到停止返回 `already_completed`，`stopped` 和 `retrySafe` 均为 `false`。
- 该批次完整状态快照为 1458 字节；无变化增量 103 字节，仅计 `structuredContent` 的 JSON。样本有限，未测长周期平均调用次数或超时率，不能据此推断长期通过率或额度节省。
- `writeScope` 仅做调度检查，不能阻止外部编辑器或越界写入。耗时指标可能重叠，不能直接相加为墙钟耗时。等待超时不会停止任务；质量统计不补猜未反馈结果。

## 回退

1. 暂停新派发，保留未确认事件、派发记录与日志，并复制一份当前状态供核查。不要删除事件档案来强行降级。
2. 在维护窗口恢复升级前首次备份中的 0.3.0 程序和两端配置（或切回经验证的 0.3.0 版本），不要覆盖原始备份。先用状态副本确认 0.3.0 能读取现有状态；若不兼容，保留现场并暂回 0.4.0，待事件处理完再降级，或在确认可接受数据回退后恢复升级前整体备份。等待中的任务不要重发，先按原请求核对。
3. 重启 DSH 并重连 MCP，确认 `dsh_health` 返回 `0.3.0`，再按 0.3.0 工具说明验证查询、等待与确认可用。0.3.0 不传 `since` 和 `instruction`，`quality.outcome` 仅限 `accepted`、`rework`、`takeover`。
