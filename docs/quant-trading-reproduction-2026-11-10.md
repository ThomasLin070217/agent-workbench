# 六个开源交易项目的复刻手册

先用固定提交的上游测试确认预期行为，再独立重写选定功能，用同一份固定输入比对输出。这样能分别检查安装、理解和复刻三件事。完整兼容每个上游项目还需要逐项覆盖资产、适配器、UI 和配置矩阵。本手册给出六条核心链路的第一轮验收。各组件的入口、状态和源码链接见[源码导读](./quant-trading-source-study-2026-11-10.md)。

## 一、复现上游

命令使用 Git 和 uv。Python 测试使用 3.13，LEAN 使用 .NET 10 SDK。先从空目录拉取固定提交。依赖安装需要网络，测试不需要配置真实券商账号或 LLM API key。下面的依赖命令以复现本次运行方式为主，部分 Python 依赖版本仍由解析器选取。

```bash
mkdir -p quant-source-lab
cd quant-source-lab

checkout() {
  git init -q "$1"
  git -C "$1" fetch --depth=1 "https://github.com/$2.git" "$3" &&
    git -C "$1" checkout --detach FETCH_HEAD
}

checkout tradingagents TauricResearch/TradingAgents 9fa1196fffbcfd9de5146d2dd2869df84ab99838
checkout vibe HKUDS/Vibe-Trading dbff8165f47401db4c3ec98acdf0577acdf87aa6
checkout hedge virattt/ai-hedge-fund 5c553b5222044f6a5527bd377b4104c50ee0ad28
checkout lean QuantConnect/Lean 3afb212b30eff5e73013b5130887a95bf9e4cb4b
checkout daily ZhuLinsen/daily_stock_analysis 15c7cdc0ca07bd71158e268fb8596f3ae356ad9b
checkout freqtrade freqtrade/freqtrade 227997806986013fb6544d9253429855c603ca97
```

每段在相应仓库根目录运行。测试数量和未完成验证见本页末尾。

### TradingAgents

```bash
uv run --python 3.13 --isolated --no-env-file --with pytest pytest -q \
  tests/test_graph_end_to_end.py tests/test_checkpoint_resume.py \
  tests/test_backtest.py tests/test_portfolio_context.py \
  tests/test_statement_knowledge_time.py tests/test_analyst_execution.py
```

### Vibe-Trading

```bash
uv run --python 3.13 --isolated --no-env-file --extra dev pytest -q --disable-socket \
  agent/tests/quantlib/test_attribution.py agent/tests/test_backtest_runner_security.py \
  agent/tests/test_paper_trade_5m_engine.py agent/tests/test_gildata_stock_selection.py \
  agent/tests/test_mandate_enforcement.py

uv run --python 3.13 --isolated --no-env-file --extra dev pytest -q --disable-socket --allow-unix-socket \
  agent/tests/test_session_service_lifecycle.py agent/tests/test_benchmark_warmup_basis.py \
  agent/tests/test_research_artifact_store.py agent/tests/test_scheduled_research_executor.py
```

### AI Hedge Fund

```bash
uv run --python 3.13 --isolated --no-project --no-env-file --with '.[x402]' --with pytest \
  pytest -q hedge_fund/pipeline hedge_fund/risk hedge_fund/portfolio \
  hedge_fund/backtesting hedge_fund/brokers hedge_fund/paper
```

### QuantConnect LEAN

```bash
dotnet test Tests/QuantConnect.Tests.csproj \
  --filter 'FullyQualifiedName~EquityFillModelTests&FullyQualifiedName!~Python|FullyQualifiedName~BuyingPowerModelTests&FullyQualifiedName!~Python'

dotnet build Launcher/QuantConnect.Lean.Launcher.csproj
(cd Launcher/bin/Debug && dotnet QuantConnect.Lean.Launcher.dll)
```

Launcher 的固定版本配置以 backtesting 环境运行 `BasicTemplateFrameworkAlgorithm`，读取仓库 Data 目录。若测试宿主在 Python.NET 初始化或终结时中止，区分 SDK 编译结果、C# 测试进程退出码和 Launcher 的回测结果。 [上游构建说明](https://github.com/QuantConnect/Lean/blob/3afb212b30eff5e73013b5130887a95bf9e4cb4b/readme.md)

本次输出的 `BasicTemplateFrameworkAlgorithm-order-events.json` 包含下面六条事件。提交事件的成交数量是 0，即使成交与提交时间戳相同，也要用事件序列和状态区分。

| 委托 | 事件顺序 | 成交股数 | 成交价 |
|---|---|---:|---:|
| 1 | submitted → filled | +688 | 144.78172417 |
| 2 | submitted → filled | −688 | 143.329151482 |
| 3 | submitted → filled | +688 | 143.372382812 |

### daily_stock_analysis

```bash
uv run --python 3.13 --isolated --no-project --no-env-file \
  --with-requirements requirements.txt --with pytest pytest -q \
  tests/test_backtest_engine.py tests/test_builtin_screening_engine.py \
  tests/test_screening_ranker.py tests/test_decision_signal_extractor.py
```

### Freqtrade

```bash
uv run --python 3.13 --isolated --no-env-file --with-requirements requirements-dev.txt \
  pytest -q tests/optimize/test_backtesting.py

uv run --python 3.13 --isolated --no-env-file --with-requirements requirements-dev.txt \
  pytest -q tests/freqtradebot/test_worker.py tests/plugins/test_protections.py \
  tests/exchange/test_exchange.py -k 'worker or protection or dry_run or dry_limit'
```

## 二、独立复刻时先统一输入

先固定两只合成标的、三个交易日、一个市场和一个时区。行情每条同时有 bar 时间与可见时间，新闻和财报另记披露时间。给模型和外部数据服务注入固定响应，避免网络或模型波动遮盖程序错误。记录代码提交、配置、数据来源与快照版本。

| 对象 | 最少字段 | 由哪一层生成 |
|---|---|---|
| Evidence | 标的、来源、观察时间、可见时间、值、质量 | 行情、公告或新闻适配器 |
| ResearchOpinion | 标的、as-of、评级或信号强度、证据 ID、理由 | 研究 Agent 或量化模型 |
| PortfolioTarget | 标的、原始及最终权重、调整原因、评估 ID | 组合和风控 |
| OrderIntent | 目标版本、账户、标的、方向、数量、有效期、幂等键 | 订单构造 |
| Fill / Ledger | 委托 ID、成交 ID、时间、数量、价格、费用、账本版本 | 成交模型和账本 |

这些是独立实现用的公共对象。各上游项目自有 schema，做行为对照时用小适配层投影字段。分开记录三种时间，即证据何时可见、决策何时产生、成交何时生效。

### 1. TradingAgents 的最小复刻

1. 定义图状态。输入标的和日期，给四个分析师各建一条私有消息链，只允许写各自的 report。并发启动 Memory，四份报告和记忆齐备后进入辩论。
2. 用规则实现 analyst ↔ tools 的有限循环，以及 `Bull → Bear → Research Manager → Trader → Aggressive → Conservative → Neutral → Portfolio Manager`。把每个角色的输入和状态更新分开，按配置重复辩论节点。
3. 用固定模型输出测试评级。校验五档枚举，文本兼容路径出现冲突时保存 `REVIEW`，保留原始输出方便追查。
4. 模拟报告后、裁决前中断。用原输入恢复时沿用已完成状态，改组合快照或模型配置后启动新线程。再做分析日期截断和独立评级回测。

**验收。** 单轮有两次研究发言、三次风险发言和一个最终评级。把未来披露的财报放进 fixture，报告里读不到该条记录。空记忆、记忆结算失败与恢复都可观察。检查点命中后的下游结论使用本次输入对应的证据。

### 2. Vibe-Trading 的最小复刻

1. 做单会话 Web 或 CLI 入口，先定义 `session → attempt → tool event → result`。模型、工具和持久层都可替换。两个同时发来的请求只能有一个占用该会话。
2. 实现一个读取本地行情的回测工具。运行目录保存配置、数据区间、指标、权益和成交。用子进程状态跟踪取消、超时和失败。后续对话只读已有运行 ID 时复用它的产物。
3. 写版本化研究报告。新版本链接前一版本和证据，调度研究绑定已确认的任务配置。分别加选股、组合诊断和归因接口，每种输入和产物独立验收。
4. 以假券商实现只读、paper、受授权写入三种权限。给授权装上过期、账户绑定、暂停和风险限制，并把结果写入可查的审计。A 股模拟单独验证买入当日可卖数量、涨跌停和五分钟路径。

**验收。** 两轮研究引用同一 run ID，回测只执行一次。报告修改后能分别读出两个版本。给 100、110、121 的预热收盘、评估开盘和评估收盘，基准收益是 10%。授权缺失、过期、账户不符、无法定价时假券商调用计数是零。

### 3. AI Hedge Fund 的最小复刻

1. 实现 `predict(ticker, as_of, data) → Signal`，策略按权重合并信号，基金按资本份额净额合并策略。用两个固定模型、两个策略和两只标的验证正负信号冲销。
2. 先复刻 long-only 或普通净额分支的单票、净敞口、总敞口限制，再加保持比例分支、因子和回撤限制。每次缩减保留触发原因和前后值。
3. 实现一个 `advance` 循环。检查时钟和账本，执行上一期 pending，按成交更新余额，再根据新收盘生成下一期 pending。把目标股数、现有股数、订单差值和成交回报分别保存。
4. 用内存和文件实现同一个 broker 接口。账本按会话序列追加记录，启动时重放和对账。在成交与落盘之间注入失败，下一轮可识别差异并暂停。继续加成本、ADV 限量、最小交易额、分钟 bar、刷新评估与策略计分。

**验收。** 给 10,000 元现金、最终 4% 权重、T+1 收盘价 20、0 成本、当前 0 股，执行时得到 20 股、9,600 元现金和 10,000 元净值。加入固定 2 元费用后，成交数量仍为 20，现金和当日净值各减 2 元。重复回放得到同一份标准化账本，单独改 broker 余额会触发对账失败。

### 4. LEAN 的最小复刻

1. 实现一个严格单调的市场时钟。把行情事件聚合成数据切片。证券保存市场、时区、交易时段、当前行情、仓位、费用和成交规则。
2. 做两条入口。经典策略直接提交订单，Framework 策略走 Insight → 目标股数 → 风控覆写 → 执行。订单接受、撤销和成交用不同的事件。
3. 先实现单市场的 Market 与 Limit，购买力校验通过后进入 pending。模拟券商按事件时钟判断可成交性，填入费用与滑点后通知交易处理器。
4. 只在收到成交事件时更新现金和仓位，按成交 ID 去重，再调用算法回调。覆盖部分成交、取消、休市和过期报价之后，再逐个增加其他订单类型和资产。

**验收。** 目标 20 股，第一笔成交 8 股时，持仓为 8、剩余 12。重复收到第一笔成交回报时两者不变。之后取消只移除未成交的 12 股。购买力不足时无成交，市场数据过期时按选定 FillModel 保持等待。

### 5. daily_stock_analysis 的最小复刻

1. 把行情抓取抽成 adapter。固定源 A 故障、源 B 成功的例子，记录来源、标准化代码、行情交易日及降级原因。
2. 给 YAML 策略一个合成快照，用硬筛缩小候选池，再对留下的标的计算日线特征和分数，按稳定顺序产生短名单。把 LLM 排名和深研做成可选步骤。
3. 让单股管线读取行情、趋势和带日期的证据，产出结构化报告。历史记录成功保存后才能写对应信号，报告与通知分别记状态。
4. 用未来 N 根实际交易日行情评估信号。实现无法评价状态和方向正确性，不同信号版本和数据质量要能回看。

**验收。** 同一快照、策略和随机种子得到相同短名单及漏斗。关闭 LLM 后仍能产生规则排名。报告入库失败时没有孤立信号。后续行情不足时返回 `insufficient_forward_bars`。

### 6. Freqtrade 的最小复刻

1. 实现 Worker 状态切换和单轮顺序。读行情并计算策略，先对账未结订单，再处理退出、仓位调整及新开仓。限制每轮可用的持仓槽位。
2. 为一个交易对实现 Trade、Order、Wallet、PairLock。用假交易所验证未成交、部分成交、完全成交、超时撤单和重启恢复。
3. 做独立历史循环，将信号后移一根 K 线。定义开盘成交、限价在 OHLC 内可达、止损与 ROI 冲突优先级等规则，并将规则写进运行结果。
4. 接一条模拟订单路径，给相同策略喂离散盘口更新。比较历史回放与模拟实时的成交差异，检查差异能落到订单、时间和行情证据。

**验收。** T 日信号在回测的 T+1 才能入场。已有退出订单和新信号同轮出现时，先处理订单。撤单后由剩余仓位决定后续动作，保护锁阻止新入场。用同根 K 线同时触发 ROI 与止损，给出本模式的确定性退出理由。

## 三、交付验收顺序

1. **固定数据跑通。** 从证据到订单及账本，给出逐步 JSON 事件和人工可核对的现金、持仓、净值。
2. **与上游逐行为对照。** 用本手册的测试做入口，再选一个上游小 fixture，通过适配层比对各步输出。评级这种模型产物要么使用固定返回，要么用证据、状态和约束验收，避免比较自由文本。
3. **主动测试差异。** 逐次改变一个输入，例如把财报发布时间移到 cutoff 之后、从次日开盘改成次日收盘，或模拟同一成交回报投递两次，核对哪个状态发生变化。
4. **按需扩展全量兼容。** 每个市场规则、券商能力、UI 操作与恢复策略各自列出入口、配置、测试和期望结果。只有目标范围里的条目全有证据，才能称该范围复刻完成。

## 本次验证记录

| 项目 | 本地结果 | 样本范围 |
|---|---|---|
| TradingAgents | 93 通过 | 图端到端、恢复、评级回测、组合上下文、财报可知时间 |
| Vibe-Trading | 311 通过，两组分别为 213 和 98 | 归因、A 股五分钟 paper、Gildata 接口、mandate、会话生命周期、研究产物、基准、调度 |
| AI Hedge Fund | 262 通过 | 组合、风控、session、回测、broker、paper 账本 |
| QuantConnect LEAN | C# Launcher 构建和默认回测成功，3 笔订单；选定 NUnit 测试进程中止 | 默认策略输出权益和订单事件。选测退出前报告 27 项通过，随后 Python.NET GIL finalizer 抛异常，整组计为未完成 |
| daily_stock_analysis | 89 通过 | 筛选、排名、信号提取与历史窗口评估 |
| Freqtrade | 568 通过，6 跳过 | 120 个回测用例，另有 448 个 worker、保护锁与 dry-run 相关用例 |

Vibe-Trading 的第二组测试通过 Unix socket 支持异步事件循环，仍使用 `pytest-socket` 阻止网络连接。以上结果覆盖所列测试与 LEAN 默认 C# 回测。模型服务、商业数据、完整 UI、真实券商连通性和从零重写后的对照测试尚无运行结果。
