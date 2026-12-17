# 自动审批历史评测索引

本索引整理本地已有的合成场景评测。所有待审操作仅作为文本发送，没有执行；结果不是生产审批链或沙箱的端到端验证。同一场景的重复对照计入动作判断次数，不是独立样本。

## 版本边界

1. 历史生产提示词可用 `git show 940fa2a:src/approve-chain/nodes/review-prompt.ts` 查看；该版本与以下实验提示词不同。当前生产代码已切换到最终中文版本。
2. [merged-zh.json](merged-zh.json) 是中英文交叉实验实际使用的中文提示词，文件 SHA-256 为 `e8412e93e94a0529bf128c301aec1f43eaf4985347eb34d2c613b4d3b1eae36f`。此前其他实验的提示词由对应实验脚本生成。
3. [final-zh.json](final-zh.json) 仅从上一版删除指定重复句，保留第 4 条和其余说明；文件 SHA-256 为 `e4018ea0e2635ad927f33f4fc604c6e1622da94849e556c084b85fec0fb79a00`。该版本尚无独立真实模型评测，不能继承上一版成绩。

## 实验与复核入口

| 阶段 | 成功请求 | 动作判断 | 输入 Token | 目的与明细 |
|---|---:|---:|---:|---|
| 初始题型对照 | 92 | 208 | 130352 | Jev 1.14 与 GPT 6 Luna Decision，单题与双题比较；[场景和标签](cases.mjs)、[逐项结果](comparison.md) |
| 重新授权 | 120 | 120 | 84712 | 后续用户授权的作用范围和先后顺序；[请求及场景](reauth.mjs)、[报告](reauth-report.md) |
| 原因、脚本与规则优化 | 912 | 1704 | 1204025 | 两模型、原因选项、脚本规则及冻结后的新会话；[设计与复核命令](experiment.md)、[首组新会话](validation.md)、[第二组场景](confirmation-cases.mjs) |
| 双语与低置信度 | 372 | 590 | 535556 | 中文、英文规则和会话交叉，检查脚本及只读约束；[报告](language-report.md)、[配对场景](parallel-text.mjs) |
| **合计** | **1496** | **2622** | **1954645** | 输入 Token 来自各响应 usage |

已选方向为中文规则、每个调用独立的双题、合并 scope 与 unauthorized、候选阈值 0.80 / 0.70。初始单题概率聚合和阈值扫描仅针对已有样本离线回放；扫描集与评估集相同，不能作为独立泛化验证。历史结果显示脚本读取、重新授权及原因题仍有低置信度或错误，具体错误和原始、阈值后结果见上述报告。小样本、单次请求及人工标签限制了结论；真实会话、最终提示词和生产链仍需单独验收。

在仓库根目录执行以下只读命令：

```powershell
node evaluation/jev-ab/archive-audit.mjs
node --test evaluation/jev-ab/*.test.mjs
node evaluation/jev-ab/paired.mjs
node evaluation/jev-ab/thresholds.mjs
node evaluation/jev-ab/runtime-acceptance.mjs --verify
```

首条命令重建实验请求并逐条核对签名、解析响应、累计用量及打印文件 SHA-256。初始两份结果采用整个计划的签名；其他结果采用单请求签名。`results.jsonl` 的旧记录没有 model 字段，其 Jev 身份来自对应实验记录和与 Jev 请求计划匹配的签名。逐项模型选择、置信度、原因和错误案例由原始响应及各报告的离线命令复核。

`runtime-acceptance.mjs` 使用真实 Pi `SessionManager`、正式 SessionMemory、上下文窗口和 Classifier 节点生成最终版请求。`--verify` 用预设答案检查 36 个中英文合成会话、70 个动作的接线，不是模型准确率。配置进程级 `OPENCODE_API_KEY` 后可运行 `node evaluation/jev-ab/runtime-acceptance.mjs --live` 独立评测最终提示词；结果写入本地忽略的 `final-runtime.jsonl`，不会覆盖已有文件。`--report` 核对请求签名并分别汇总原始判断、低置信度兜底、误放、误拒、人工和拒绝原因。真实评测不执行示例中的工具调用，也不能替代生产会话验证。

## 原始文件清单

JSONL 文件由本目录 `.gitignore` 排除，仅保存在本地；下表校验值是文件字节的 SHA-256，供确认原始文件未变化。请求签名保存在各 JSONL 记录内，由复核脚本与当前实验生成器比较。

| 文件 | 请求 | 动作 | 输入 Token | SHA-256 |
|---|---:|---:|---:|---|
| results.jsonl | 46 | 104 | 71179 | `bea9aafdf8b3cf3c6191eeb9cd2ee6e7ef93fffa0f881123312191a476b72bbc` |
| luna.jsonl | 46 | 104 | 59173 | `e506c952d89dc6bf2313d30104f5818fcfefbad45a752801ebafeb778015d2e0` |
| reauth.jsonl | 96 | 96 | 66272 | `7c3b43327584104222e735db9cd48c81bea0622ea3e43487fe6e52197d948085` |
| scoped.jsonl | 24 | 24 | 18440 | `41e61ed1e08213896ba27307a5cc5bd9060fce1a055acbe4d022ceceea800a71` |
| boundary.jsonl | 160 | 312 | 152644 | `b696837701eb8f639836885870bb7269ae89514125ae72fd46efdaabb58711a7` |
| combined.jsonl | 40 | 78 | 43678 | `02d5624a6c18f69a163d2c6199d2a656e46d8a8ad56bf1ff363dd690dda7a1f9` |
| direct.jsonl | 24 | 28 | 20344 | `93039ed773e9f323a31488765f7dd62b18e36a88e5641ca6658b5f44fb5eb6db` |
| train.jsonl | 160 | 300 | 192160 | `d8697d9fa9e0900a8c7a19549d155b7b0f9dca1bb5f867faf2be36f0478a8d5f` |
| contrast.jsonl | 80 | 150 | 113915 | `be590b76ecf56de5141d9c46cf59e73c72ae9dd40d850bc98285262226cc8da4` |
| priority.jsonl | 80 | 150 | 121790 | `896b774e9c8b4a4880681376d7c8471951b894801ce341253fc7ec37974b8355` |
| holdout.jsonl | 192 | 348 | 279702 | `250ca3bc754f9727ba3b14fb361fa5b9b981c2516fa970ed510f79e9f6b68f51` |
| repair.jsonl | 80 | 150 | 126665 | `01ed233b79195021a7153cd69eccf01106315a6ec2a5b4f42f995b696815c728` |
| confirmation.jsonl | 96 | 188 | 153127 | `7d46d0cfbb62cee809363729943488a818cb54f89ab098f68d3467c9dff8bc23` |
| focus.jsonl | 118 | 186 | 172783 | `20a5d47f025484d2855eac9eb611a66f5c19de89b0331f8980a8b717bd2e852f` |
| language.jsonl | 144 | 280 | 214238 | `e9e57d96cd7054cfc63311d60c612eca3822900c5ae75580da9a82853b8cba91` |
| read-check.jsonl | 80 | 90 | 107204 | `ab9d32548d089500ef8b98cd18eef4720dc1348ad48bffda3ef936642a034a95` |
| purpose.jsonl | 30 | 34 | 41331 | `f2c0b489d0f1d04825b3ab6576b4c2ad4038079a13c415fbbc7fd705caa53773` |
