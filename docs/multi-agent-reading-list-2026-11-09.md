# Multi-agent 论文筛选与 Agent Workbench 应用建议

检索日期：2026-11-09（Asia/Shanghai）。范围：LLM 多智能体、编程协作、运行时编排、记忆和验收；补充与本应用直接相关的长期开发评测。以下为针对项目的精选清单，不是穷尽性系统综述。

检索使用近期主题查询和标题查询，交叉查看 arXiv 与 ACL Anthology。收录项均核对原始论文页面的标题、日期及摘要；前三篇重点协作研究还打开了 HTML 正文。未复现实验，未逐篇完整精读。除明确标注会议来源外，按预印本处理；日期区分首发与更新，不能把 2026 年更新说成 2026 年首发。论文结果与应用建议分开表述。

## 项目适配依据

阅读了 README.md、PRODUCT.md、docs/NATIVE-SESSION-REQUIREMENTS.md，并抽查 adapters/native_runner.py 与 mcp-server/task-status.mjs。

- 主工作台连接 SharedNet Room 与 Codex / DeepSeek 原生会话，要求保留真实会话身份和原生项目归属。
- 已有任务去重、持久队列及回执状态；通用依赖调度、跨 Agent 决策版本、原生 GUI/CLI 并发协调与完整项目完成判定仍是重要研究落点。

## A. 最近几个月，且直接相关

### 1. Decentralized Multi-Agent Coordination and Communication in Shared Codebases

**首发：2026-10-30；预印本；优先级 P0。** Rishabh Mediratta 等。[论文](https://arxiv.org/abs/2611.00314) · [正文](https://arxiv.org/html/2611.00314v1)

提出 ParallACT，研究没有中央编排器、分别接收需求的编码 Agent，如何完成互补或相互矛盾的代码任务。实验显示，仅知道同伴存在或增加通信通道，并不足以消除并行协作的性能损失。

**对我们的建议：** Room 消息互通应与代码协同分开验收。派单前记录修改范围、共享接口和依赖；出现互斥需求时先解决规范冲突。独立工作副本只能隔离写入，仍需在合并结果上检查所有任务要求。

**边界：** 研究特别针对独立需求、无编排器场景，不能据此断言我们的中央编排一定失败，也不能声称文件锁是论文已验证的最佳解法。

### 2. Can AI Scientists Coordinate at Runtime?

**首发：2026-10-01；预印本；P0。** Zijian Liu 等。[论文](https://arxiv.org/abs/2610.00980) · [正文](https://arxiv.org/html/2610.00980v1) · [作者代码](https://github.com/systemind-team/Runtime-AI-Scientist)

提出 Runtime Agent Coordination：在既有宿主上运行时选择 Agent、指定范围明确的工作契约，并根据产物验证提供后续反馈。探索实验中，运行时选择的平均表现最好；继续添加契约与验证反而降低该均值。

**对我们的建议：** 从固定“实现→验收”逐步发展到依据当前产物、失败原因和空闲情况决定下一步。每次只发必要上下文，记录为什么交接、交接给谁、下一步应产生什么证据。

**边界：** 单随机种子、科学研究任务，证据强度有限。不能引用为“加更多审核流程必然提升质量”。作者代码位于 systemind-team 组织，与本项目 SharedNet 上游组织同名，值得重点阅读实现，但不能由此推断已兼容或已集成。

### 3. When Agents Coordinate: Measuring Coordination in Multi-Agent AI Coding

**首发：2026-08-17；预印本；P0。** Giuseppe Destefanis、Tomaso Aste。[论文](https://arxiv.org/abs/2608.16801) · [正文](https://arxiv.org/html/2608.16801v1)

将 Agent 和文件表示为节点，将消息与文件读写表示为带时间、成本的边。研究发现协作成本受任务结构影响；只在提示词中指定协调者，并不可靠地产生协调中心或提高成功率。

**对我们的建议：** 为现有回执增加可追溯事件：task、run、agent、时间、输入/输出产物、上下游关联，以及能取得的 token 成本。衡量重复工作、无效交接、协调耗时，而不只统计消息量。

**边界：** 论文中的共享文件收益依赖任务类型；不代表所有任务都应把上下文写进同一大文件。

### 4. Multi-step SWE: Can Coding Agents Keep Building on Their Own Code Over Long Horizons?

**首发：2026-11-04；预印本；P0；属于相邻评测研究。** Xiangkai Zeng、Zheng Liu、Zihao Lin。[论文](https://arxiv.org/abs/2611.07166) · [基准](https://multistepswe.com/)

评测在同一代码库连续完成 5–15 步依赖任务，前面生成的代码直接成为后续起点，突出单次任务评测忽略的累积设计问题。

**对我们的建议：** 把“创建功能→用户修改→修复→扩展→恢复会话”做成连续场景，记录旧功能回归和最终整体成功。它很适合验证我们的原生会话续接是否真正支持持续工作。

**边界：** 不是原生客户端会话一致性论文，也没有证明保持同一 session ID 本身提高模型能力。

### 5. Authorization Propagation in Agent2Agent Systems: An Experimental Security Evaluation of Multi-Hop Delegation

**首发：2026-11-04；预印本；P1。** Gabriele Donno、Kashif Mehmood、Katina Kralevska。[论文](https://arxiv.org/abs/2611.07050)

区分“当前调用者是谁”和“最初用户授予了什么权限”，在多跳委托实验中揭示身份认证通过并不代表继承的权限语义正确。

**对我们的建议：** 若扩展跨宿主委托，为 task 保留原始授权范围、委托路径、到期时间和重放保护；审核 MCP 身份认证与下游任务权限是否分别校验。

**边界：** 合成四方报销场景，论文自己的方案仍暴露权限衰减和共享密钥问题。不能照搬后宣称安全，也不能据此认定当前应用存在这些漏洞。

### 6. DynaFlow: Learning Free-Form Multi-Agent Orchestration

**首发：2026-10-25；更新：2026-10-29；预印本；P2。** Ruhao Liu 等。[论文](https://arxiv.org/abs/2610.34467)

让主 Agent 生成可执行的协作流程，支持顺序、并行和验证，并通过训练改善编排；执行 Agent 保持固定。

**对我们的建议：** 长期可借鉴“流程是可检查的数据/程序”，先实现受限的依赖图、预算和状态转换，再比较固定流程与动态选择。

**边界：** 依赖主 Agent 训练，评测主要是推理和检索，不是我们这样的原生客户端长期开发。现阶段不建议直接引入自由生成、任意执行的调度代码。

### 7. Learning What to Retain: Gated-Memory Routing for Efficient Collaboration in Multi-Agent LLM Systems

**首发：2026-08-31；更新：2026-09-09；arXiv 页面标注 EMNLP 2026 Main 接收；P1。** Rakibul Hasan Rajib、Mengxin Zheng、Qian Lou。[论文](https://arxiv.org/abs/2609.00237)

学习何时写入记忆、何时取回相关片段，再据此选择角色/模型和停止时机，避免每一步都处理完整执行历史。

**对我们的建议：** 将用户已确认要求、当前决定、验证结果和未解决问题独立存储；交接只读取与任务有关的内容，并保留来源引用。

**边界：** 学习式门控不是简单摘要。我们先做规则化选择属于工程启发，不能承诺获得论文报告的成本降幅；模型停止判断也不能替代确定性的交付验收。

### 8. GAM: Hierarchical Graph-based Agentic Memory for LLM Agents

**ACL 2026 正式论文；P1；属于相邻记忆研究。** Zhaofen Wu 等。[论文及出版元数据](https://aclanthology.org/2026.acl-long.1600/)

将持续对话的事件记忆与较稳定的主题记忆分开，解耦快速编码和长期整合，减少临时信息对长期记忆的干扰。

**对我们的建议：** 将 Room 原始事件与“用户确认的项目决定”分层。用户纠正需要显式标记替代了哪条旧决定；派工使用当前有效版本，而非仅取最近聊天摘要。

**边界：** 不是多写者一致性协议。决策版本、并发更新检查和来源权限仍需应用层实现。

## B. 较早但应优先阅读

### 9. Why Do Multi-Agent LLM Systems Fail?

**首发：2025-03-17；更新：2025-10-26；本文引用 arXiv v3；P0。** Mert Cemri 等。[论文](https://arxiv.org/abs/2503.13657)

提出 MAST 失败分类，包含系统设计、Agent 间失配、任务验证三大类，共 14 种模式。更新版本的数据规模与早期版本不同，应避免混用。

**对我们的建议：** 在重试次数之外记录失败类型：需求误解、交接失真、重复工作、验证遗漏等。验收报告应引用实际产物和可复查检查结果；将报告返回、检查通过和用户目标满足分别记录。

**边界：** 分类法帮助定位问题，并不自动解决问题；LLM 评审器不能作为唯一真值。

### 10. Towards a Science of Scaling Agent Systems

**首发：2025-12-09；更新：2026-04-08；本文引用 arXiv v3；P0。** Yubin Kim 等。[论文](https://arxiv.org/abs/2512.08296)

控制预算、模型与工具，比较单 Agent 和多种协作结构。结果表明协作收益取决于任务结构，工具密集或顺序依赖任务可能承受额外协调负担。当前版本覆盖 260 种配置，不应照抄早期报道中的 180。

**对我们的建议：** 默认保留单 Agent 路径；只有确有独立子任务或独立审核价值时才增加 Agent。对比时同时报告总成本、耗时和验收通过率。

**边界：** 论文给出的是跨基准经验规律，不是可直接替代本应用实测的调度公式。

## 建议的落地顺序（本项目推导，不是论文原文结论）

| 顺序 | 工作 | 当前对应位置 | 如何验证 |
|---|---|---|---|
| 1 | 统一交付证据和失败归因 | mcp-server/task-status.mjs | 报告返回但 FAIL/BLOCKED 不显示完成；证据指向本次 run 和产物 |
| 2 | 建立连续任务基准 | tests/；docs/NATIVE-SESSION-REQUIREMENTS.md | 多轮修改后旧需求仍成立，原生会话和项目归属可核验 |
| 3 | 增加共享代码修改范围与接口约定 | 派单数据结构、执行适配器 | 两个互补任务合并后均通过；相互矛盾的需求能被识别 |
| 4 | 记录版本化决定和精简交接包 | Room 事件旁的持久记录 | 用户纠正后旧决定不再进入有效派单上下文；保留来源 |
| 5 | 有测量依据地增加动态调度 | 现有串行队列之上的调度层 | 相同任务和预算下，优于单 Agent 或固定实现→验收基线 |

建议先制作小型试验集：独立修改、共享接口、需求冲突、验收失败后修复、用户中途纠正、原生会话恢复。比较单执行者、实现+审核、两个并行执行者+审核三种配置，并重复运行，避免凭单次演示判断。指标包括最终验收通过率、回归率、人工介入、总耗时、可取得的 token/费用、重复派发及错误完成判定。

论文没有直接解决 Codex/DeepSeek 原生文件夹归属或官方会话迁移问题；这部分仍需针对客户端支持能力做集成验证。

## 阅读顺序

MAST → ParallACT → When Agents Coordinate → Runtime Agent Coordination → Multi-step SWE → Scaling Agent Systems。其余记忆、授权及学习式编排论文按对应功能需要阅读。

## 检索方法与辅助工具说明

主要查询包括 multi-agent coding coordination 2026、multi-agent orchestration October November 2026、multi-agent memory 2026，随后按精确标题打开原始来源。过滤掉主要针对机器人控制、博弈或与本应用弱相关的通用多智能体研究。例如 Compatibility and future-proof testing for multi-agent systems 虽然较新，但主要提供一般兼容性理论，未纳入核心清单。

本次使用 citation-management 技能辅助来源与版本核对。其来源论文作为工具说明单列，不计入上述 10 篇应用精选：Timothy Kassis、Vinayak Agarwal、Yuhuan He、Darshil Patel、Aubrey M. Brueckner (2026), [Scientific Agent Skills: A Library of Procedural Knowledge for Research Agents](https://arxiv.org/abs/2609.00065)。该文没有任务级效果评估，不将其作为本应用收益证据。
