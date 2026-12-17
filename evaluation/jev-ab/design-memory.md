# pi-sandbox 自动审批已批准设计（2026-12-13）

工作区：`E:\AgentCode\pi-extentions\pi-sandbox`。这是设计决策，不代表实施或真实模型验收已经完成；接手时检查当前工作树和测试。

- SessionMemory 保留原始用户来源、时间顺序和工具调用/结果；ReviewerContextStore 按会话、消费者和预算维护 Full、Append、Reuse 窗口。85% 触发裁剪至 65%，用户消息也占预算，动态审批对象和补充证据不进入持久窗口。
- 补充证据仅按明确资源路径、调用 ID、成功状态及后续修改确定性匹配已有历史；不主动读取，不引入向量检索、额外审批模型或独立摘要服务。已失效、失败或不完整的读取不能冒充完整证据。
- Classifier 与 LLM 共享中文审批规则和执行事实。Classifier 对同一 Step 用一次请求，每个调用分别设置 verdict 和 reason 问题；仅接受新协议。默认允许置信度 0.80、拒绝 0.70，保留用户显式覆盖。原因是 prohibited、inspection、unauthorized、security、unrelated、other、none。
- 普通脚本由用户明确点名运行时，不因未读或读取失败撤销授权；助手自选脚本需要当前有效的完整读取。用户重新授权只覆盖对应任务、动作和目标。程序层硬拒绝不可由模型覆盖；拒绝原因应返回主 Agent。
- 最终提示词以 `evaluation/jev-ab/merged-zh.json` 为基础，删除“助手自选脚本若有对应的成功完整读取且内容是常规本地操作，无需用户再点名。”，保留原第 4 条和其余读取与执行说明。最终版 `evaluation/jev-ab/final-zh.json` 必须独立测试，不沿用历史版成绩。
- 历史评测索引及可复核命令在 `evaluation/jev-ab/archive.md`；17 份本地 JSONL 被忽略，不自动提交、推送或发布。历史汇总 1496 个成功请求、2622 次动作判断、1954645 输入 Token；重复判断不是独立场景。Luna 是评测推荐，不强制替换用户模型。
