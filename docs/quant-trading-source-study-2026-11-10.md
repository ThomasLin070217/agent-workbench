# 六个开源交易项目的源码导读

研究日期为 2026-11-10（北京时间）。下文以表中的提交为准。运行命令、复刻顺序和验收案例见[复刻手册](./quant-trading-reproduction-2026-11-10.md)。

| 项目 | 固定提交 | 最值得复刻的核心 |
|---|---|---|
| TradingAgents | [`9fa1196`](https://github.com/TauricResearch/TradingAgents/tree/9fa1196fffbcfd9de5146d2dd2869df84ab99838) | 分析并发、辩论路由、研究记忆 |
| Vibe-Trading | [`dbff816`](https://github.com/HKUDS/Vibe-Trading/tree/dbff8165f47401db4c3ec98acdf0577acdf87aa6) | 对话到工具与研究产物的工作台 |
| AI Hedge Fund | [`5c553b5`](https://github.com/virattt/ai-hedge-fund/tree/5c553b5222044f6a5527bd377b4104c50ee0ad28) | 从投资观点到净额组合，再到可回放账本 |
| QuantConnect LEAN | [`3afb212`](https://github.com/QuantConnect/Lean/tree/3afb212b30eff5e73013b5130887a95bf9e4cb4b) | 市场时钟、订单事件、证券级成交与购买力模型 |
| daily_stock_analysis | [`15c7cdc`](https://github.com/ZhuLinsen/daily_stock_analysis/tree/15c7cdc0ca07bd71158e268fb8596f3ae356ad9b) | 市场筛选、多源行情降级、单股诊断与信号复盘 |
| Freqtrade | [`2279978`](https://github.com/freqtrade/freqtrade/tree/227997806986013fb6544d9253429855c603ca97) | 机器人循环、订单同步、仓位生命周期与历史模拟 |

## 用同一个例子理解六个项目

假设周一收盘，一条规则把合成标的 AAA 放进候选池，模型认为值得研究，组合层随后算出 8% 的目标权重。这里有四件不同的事。候选入围是筛选结果，模型给的是研究观点，8% 是组合层在政策约束下算出的目标，实际买到多少只能由成交回报和账本确认。六个项目的重心就在这些交接点上。

| 你问的问题 | 对应项目 | 看哪种产物 |
|---|---|---|
| 为什么把 AAA 放进候选池？ | daily_stock_analysis | 筛选漏斗、分数、数据来源、报告 |
| 同一份证据为什么能支持两种观点？ | TradingAgents | 独立分析报告、辩论记录、评级 |
| 下次对话如何接着这次研究做？ | Vibe-Trading | 会话尝试、运行产物、证据引用和报告版本 |
| 多个策略的观点如何合成 8%？ | AI Hedge Fund | 原始权重、裁剪事件、最终权重、会话账本 |
| 什么时间、以什么规则成交和更新持仓？ | LEAN | 数据切片、订单票据、成交事件、现金和仓位 |
| 订单挂着没成交，机器人下一轮怎么办？ | Freqtrade | 未结订单、交易状态、保护锁和持久化记录 |

## 1. TradingAgents

**入口与状态。** `main.py` 展示库调用 `TradingAgentsGraph.propagate(ticker, date)`，CLI 另有流式展示。图运行先确定标的、分析日期及可选组合上下文。分析师各有子图，私有消息历史承载模型与工具往返，主图只接收各自的报告字段。可用分析师和 Memory Log 同时起跑，聚合边等前置节点完成才进入 Bull。工具轮数达到上限后会要求模型收尾，收尾节点直接结束子图。快速模型服务分析师和研究、风险辩论节点，深度模型用于关键经理节点，具体分配见工厂调用。 [运行入口](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/main.py) · [图的编排](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/graph/setup.py)

**怎么达成结论。** Bull 与 Bear 轮流改写投资辩论状态，计数到 `2 × max_debate_rounds` 后交给 Research Manager。Trader 读取研究计划并拟定交易观点，Aggressive、Conservative、Neutral 再围绕该提案轮流写入风控辩论状态，到 `3 × max_risk_discuss_rounds` 后由 Portfolio Manager 定稿。五档评级优先读取结构化结果，兼容旧结果时从文本找明确评级，缺失或冲突会落到 `REVIEW`。组合快照用于丰富判断，经理字段包含建议、依据和可选目标价。 [转移规则](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/graph/conditional_logic.py) · [输出模型](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/agents/schemas.py) · [评级回退](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/agents/rating.py)

**日期、恢复、回测。** 数据工具有日期窗口和供应商路由，原始财报还涉及披露可知时间。启用检查点时，线程身份包括标的、日期、分析师、模型配置和组合指纹，改变输入应创建新运行，成功后清理对应检查点。记忆并行结算过往评级，到期后根据相对基准的结果生成反思，读取上下文时受本次日期限制。其回测是 `ticker × date` 的评级评估，有独立记忆、失败单元和跳过已完成记录的逻辑。结算从分析日后的第一个收盘起算，评级评估无需维护共享现金、挂单或逐笔成交。 [图运行](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/graph/trading_graph.py) · [供应商路由](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/dataflows/router.py) · [结算](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/memory/settlement.py) · [评级回测](https://github.com/TauricResearch/TradingAgents/blob/9fa1196fffbcfd9de5146d2dd2869df84ab99838/tradingagents/backtest.py)

## 2. Vibe-Trading

**入口与会话。** CLI 和 Web API 是不同入口。会话服务管理消息、attempt、取消、同一会话的占用以及中断恢复，再把消息与上下文交给 `AgentLoop`。循环根据模型请求调用可见工具，把结果继续交给模型，同时通过事件让前端看到执行进度。会话负责用户对话，运行目录和研究 artifact 负责落盘结果。研究产物可以有版本、证据引用和数据日期，后续研究可检索已有的回测产物。调度研究另有 `scheduled_research` 模块，应与实盘 runner 的 scheduler 分开读。 [API](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/api_server.py) · [会话](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/src/session/service.py) · [Agent 循环](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/src/agent/loop.py) · [研究指南](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/guides/research.md)

**两条模拟路径。** 回测工具启动子进程，runner 读取运行配置、策略和行情，按市场规则选择引擎，生成净值、成交、指标等产物供后续解读。这个提交上的未发布修复把基准的起点对齐到首个评估 bar 的开盘，也会拒绝无法辨认市场的标的代码。模拟账户另走 paper trade 模块，日频和 opt-in 的 A 股五分钟路径有各自的输入、价格数据和结算时序。以首根评估 bar 为例，如果预热收盘 100、评估开盘 110、评估收盘 121，按开盘买入的基准涨幅是 10%。按预热收盘起算会把窗口外的跳空计入结果。 [回测工具](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/src/tools/backtest_tool.py) · [回测 runner](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/backtest/runner.py) · [模拟订单引擎](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/src/tools/paper_trade/engine.py) · [变更记录](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/CHANGELOG.md)

**组合、选股和归因。** 0.1.19 于 11 月 5 日发布，Gildata 财务查询、报告期指标选股及 Shannon 组合诊断分别显式启用。账户持仓查询、Shannon 诊断、已保存回测的归因是不同功能。回测归因读运行目录中的权益和基准等数据，按可用字段生成因子或 Brinson 拆解，覆盖模式受数据完整性限制。 [能力清单](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/guides/capabilities.md) · [Shannon 路由](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/src/api/shannon_routes.py) · [回测归因](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/src/api/attribution_core.py)

**订单权限。** 券商能力矩阵区分只读、模拟和实盘 profile，能力按券商与接入方式不同。以受 mandate 管理的下单工具为例，先查授权版本、有效期、暂停开关和账户绑定，再解析 intent、获取可信名义金额、读取账户及持仓，在锁内检查日计数和限制，最后允许、拒绝或暂停。人工审批属于具体配置下的路径，例如 Alpaca TAP。源码中的这些门槛与账户实际开通和连通性应分开验收。 [下单网关](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/agent/src/live/order_guard.py) · [券商指南](https://github.com/HKUDS/Vibe-Trading/blob/dbff8165f47401db4c3ec98acdf0577acdf87aa6/guides/portfolio-and-brokers.md)

## 3. AI Hedge Fund

**原描述对应旧形态。** 当前提交的 CLI 是 `aihf = hedge_fund.run:main`，无参数打开 Textual TUI。核心层级是 Fund → Strategy → AlphaModel。YAML mandate 定义策略、资本份额、风控和调仓频率，universe 在部署或回测时另传。投资人角色和 PEAD 等量化模型共用 `predict` 接口，产出方向强度、理由和元数据。 [入口](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/run.py) · [基金定义](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/fund/spec.py) · [模型接口](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/signals/base.py)

**从观点到目标。** `assess_fund` 给模型有时点约束的视图。每个策略按自己的模型权重和组合方式汇总观点，按资本份额并入基金净额权重，再统一施加风控。举例，某个标的在两个策略中分别是 +20% 和 −10%，基金给这两条策略各一半资本，则净目标是 5%。如果单标的上限为 4%，最终目标最多 4%，并记录裁剪。单票和净敞口之外还有因子、回撤、总敞口等门槛。含 dollar-neutral 策略的分支用共同缩放因子保留比例。 [策略汇总](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/portfolio/construction.py) · [决策与执行](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/pipeline/stages.py) · [风险上限](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/risk/limits.py)

**何时执行。** `advance` 验证 session 已完成、顺序合法且 broker 与账本一致，先执行之前的 pending，再估值和生成新 pending。日频通常用 T 日收盘形成判断，在 T+1 session 的收盘价成交。分钟策略以完成的 bar 为单位。若原评估与当前 session 之间隔了应评估窗口，执行阶段可在前一完成 session 刷新评估，止损清仓例外。目标权重根据执行时净值、价格、整股和当前仓位换算为订单，叠加 ADV 与最小交易额约束，并验证预计账本的单票及总敞口。 [推进函数](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/pipeline/session.py) · [订单构造](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/pipeline/execution.py)

**怎样重放。** 回测用历史时钟和 SimBroker，paper 用持久化 PaperBroker 和哈希串联的 SessionRecord。下一轮由账本重建状态，再对账。broker 文件与 ledger 分开写，执行途中失败需要靠对账和暂停显式处理。这条实现路径可比较回测与模拟账户对同一组 fixture 的输出，实盘 broker 是另外一层。 [回测](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/backtesting/fund.py) · [paper tick](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/paper/tick.py) · [账本](https://github.com/virattt/ai-hedge-fund/blob/5c553b5222044f6a5527bd377b4104c50ee0ad28/hedge_fund/paper/ledger.py)

## 4. QuantConnect LEAN

**事件总线。** Launcher 用配置选择环境、算法和数据目录。Engine 组装 setup、数据、交易、结果及实时调度处理器并选择 synchronizer。AlgorithmManager 按时间切片推进，切换时钟、更新证券及交易状态，处理预热和事件，调用用户 `OnData` 与 Framework 回调。同一模拟时钟是历史回放和交易规则的基准。理解一条 US equity 路径之后，才适合逐个读其他资产的订阅、日历、代码映射和复权。 [Launcher 配置](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Launcher/config.json) · [引擎](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Engine/Engine.cs) · [数据循环](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Engine/AlgorithmManager.cs)

**从观点到订单。** Framework 里 Universe 决定跟踪范围，Alpha 生成 Insight，Portfolio Construction 产生目标股数，Risk Management 可覆盖目标，Execution 接到合并结果后选择何时下单。用户也可以走经典 API 直接提交订单。Framework 的风险模型和交易处理层的购买力验证分别作用于目标和订单。 [Framework 主链路](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Algorithm/QCAlgorithm.Framework.cs) · [购买力模型](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Common/Securities/BuyingPowerModel.cs)

**提交、成交与记账。** BrokerageTransactionHandler 管理订单请求和票据，检查购买力及券商模型后委托 brokerage。历史模式下 BacktestingBrokerage 对待处理订单进行扫描，再让证券 FillModel 根据订单类型及行情判断成交，并应用费用、滑点等配置。成交事件回到交易处理器后更新组合及交易记录，再通知算法。理解这条链路时要区分目标股数、请求数量、已成交数量和剩余数量。行情里的高低价是否足够成交由具体证券模型、时间条件和订单类型共同决定。 [交易处理器](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Engine/TransactionHandlers/BrokerageTransactionHandler.cs) · [回测券商](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Brokerages/Backtesting/BacktestingBrokerage.cs) · [股票成交模型](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/Common/Orders/Fills/EquityFillModel.cs)

## 5. daily_stock_analysis

**两条入口。** `main.py → run_full_analysis → StockAnalysisPipeline.run` 批量分析指定标的。单股任务冻结参考交易日，抓取并保存行情，然后走传统 LLM 分析或可配置的 Agent 路径。分析可加入趋势、新闻、基本面及市场上下文。最终保存报告，后续信号提取依赖成功保存的历史记录，推送则取决于运行配置。行情抓取失败时单股任务还会尝试使用已有数据，因此复刻时应保留数据来源和新鲜度。 [CLI](https://github.com/ZhuLinsen/daily_stock_analysis/blob/15c7cdc0ca07bd71158e268fb8596f3ae356ad9b/main.py) · [单股分析](https://github.com/ZhuLinsen/daily_stock_analysis/blob/15c7cdc0ca07bd71158e268fb8596f3ae356ad9b/src/core/pipeline.py)

**数据层和机会筛选。** `DataFetcherManager` 先按市场、能力和健康状态选择数据源，处理代码映射、标准化、降级和缓存。独立的 `screen` 按策略 YAML 读取市场快照，做快照硬筛，按需补日线和上下文，再走分层排名、短名单及可选深研。源码为筛选接口声明的市场范围是 cn。看板对 A 股、港股、美股等标的提供分析，覆盖范围需要按具体能力分别核对。 [行情适配](https://github.com/ZhuLinsen/daily_stock_analysis/blob/15c7cdc0ca07bd71158e268fb8596f3ae356ad9b/data_provider/base.py) · [筛选管线](https://github.com/ZhuLinsen/daily_stock_analysis/blob/15c7cdc0ca07bd71158e268fb8596f3ae356ad9b/src/services/screening/pipeline.py) · [策略配置](https://github.com/ZhuLinsen/daily_stock_analysis/blob/15c7cdc0ca07bd71158e268fb8596f3ae356ad9b/src/services/screening/strategy.py)

**历史检验。** `BacktestEngine` 从分析或结构化 DecisionSignal 得到预期方向，按 anchor price 和后续窗口的日线衡量方向、结果等。缺少有效锚点、后续天数不足或终点价格失效有独立无法评价状态。这个指标回答“信号后来有没有看对”，不含现金竞争、订单成交、组合费用等交易引擎状态。 [信号评估](https://github.com/ZhuLinsen/daily_stock_analysis/blob/15c7cdc0ca07bd71158e268fb8596f3ae356ad9b/src/core/backtest_engine.py)

## 6. Freqtrade

**机器人循环。** CLI 的交易子命令启动 Worker，Worker 驱动 `FreqtradeBot.process`。每轮刷新市场与当前交易对，再刷新 K 线和跑策略指标。优先管理未结订单和现有仓位退出，然后可调整仓位，最后才在 RUNNING 且仍有空位时处理新入场。入场读最新策略信号，检查交易对锁、预算和可选盘口深度，再提交订单。Trade 代表仓位交易生命周期，Order 记录该生命周期下的委托，钱包根据余额和持仓给可用预算。 [Worker](https://github.com/freqtrade/freqtrade/blob/227997806986013fb6544d9253429855c603ca97/freqtrade/worker.py) · [机器人](https://github.com/freqtrade/freqtrade/blob/227997806986013fb6544d9253429855c603ca97/freqtrade/freqtradebot.py) · [策略接口](https://github.com/freqtrade/freqtrade/blob/227997806986013fb6544d9253429855c603ca97/freqtrade/strategy/interface.py) · [保护锁](https://github.com/freqtrade/freqtrade/blob/227997806986013fb6544d9253429855c603ca97/freqtrade/plugins/protectionmanager.py)

**三种运行语义。** 历史回测走独立的 `Backtesting` 循环，把信号列移一根 K 线后按时间和交易对回放，默认通常按下一根开盘入场。限价成交、同根 K 线内止损和 ROI 有确定性的 OHLC 假设。dry-run 复用 bot 的正常运行循环并用交易所行情驱动模拟订单，live 用实际交易所委托及状态。策略共享一部分判断函数，三种模式仍会因盘口、延迟、费用、成交和排队假设产生差异。 [回测代码](https://github.com/freqtrade/freqtrade/blob/227997806986013fb6544d9253429855c603ca97/freqtrade/optimize/backtesting.py) · [回测假设](https://github.com/freqtrade/freqtrade/blob/227997806986013fb6544d9253429855c603ca97/docs/backtesting.md#assumptions-made-by-backtesting) · [交易所与 dry-run](https://github.com/freqtrade/freqtrade/blob/227997806986013fb6544d9253429855c603ca97/freqtrade/exchange/exchange.py)

## 容易混淆的边界

| 名字 | 在源码中的含义 |
|---|---|
| TradingAgents 的风险辩论 | 生成下一步决策所用的观点，运行结果以研究评级为主 |
| AI Hedge Fund 的风控 | 对合成的权重确定性裁剪，并在执行前检查预计仓位 |
| Vibe-Trading 的 mandate | 约束特定账户的券商操作权限，和组合诊断属于不同路径 |
| LEAN 的 Risk Management | 可修改目标仓位，随后订单仍经过购买力及券商检查 |
| Freqtrade 的 protections | 根据运行或交易结果锁住交易对或全局新入场，保护锁和单笔退出规则分别存在 |
| DSA 的信号回测 | 回看方向和目标窗口表现，和逐笔成交模拟使用不同输入与输出 |

范围覆盖每个项目的主要入口、数据及状态、核心决策、模拟与执行边界。全量适配器、所有 UI 功能、各资产的全部成交模型、第三方专有数据和真实券商连接仍需按具体功能另建可验证样本。
