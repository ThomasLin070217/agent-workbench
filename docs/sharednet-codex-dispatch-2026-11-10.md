# SharedNet 与 Codex 派单修复记录

## 基线与根因

- 项目在 `main`，原 HEAD 为 `66044713ace86a66fe0b6b64cd4a3dcc760a35bf`，领先远端 6 个提交、落后 1 个提交。原有 `viewer.py` 修改，以及未跟踪的 MiniMax、研究笔记和股票研究文件均保留。
- `/Users/thomaslin/Documents/Work/投资/my-agents` 是符号链接。两个入口的物理目录均是 `/Users/thomaslin/Documents/Work/muti-agent`。
- PATH 中的 Codex CLI 为 0.166.0。实际运行桌面宿主是 `/Applications/ChatGPT.app` 26.1103.41825（25679），内置 CLI 0.167.0-alpha.3.2。另一个已安装但本次未使用的 `Codex.app` 是 26.1029.61003（24614），内置 CLI 0.166.0-alpha.6。生产 SharedNet 是本机源码构建 0.1.16，源码 HEAD `ec6f7f7`。
- 原执行器与桌面宿主都使用 `~/.codex`，桌面宿主打开了该目录的状态库，原执行记录保存在该目录的 sessions 中。CLI 报告用 ChatGPT 登录，且桌面接口能读取同一原生 ID。没有提取或比对两端账号标识，也没有修改 Codex 内部数据库。
- 原链路为 `room_say → SharedNet say → serve command wake → codex-native.sh → native_runner.py → codex exec resume`。MCP 的 30 秒只约束 SharedNet CLI。生产 SharedNet wake 的源码默认 40 分钟，实际股票任务的终止来自执行器自身 180 秒限制。
- 历史请求 `stock-rulebook-20261110-handoff-c713829e`，任务 `TASK-STOCK-RULEBOOK-20261110-01`，Room 序号 154，原生线程 `01a1aac2-8610-79c1-bce2-d6fabafe6897`，turn `01a1c38d-9a20-7452-b35e-b5d5569a4e09`。本机旧桥接记录起止相差约 180.12 秒，日志明确记录执行器 timeout。原生记录在 11:43:19（北京时间）启动该轮并留下工具调用，最后一条观测在 11:46:01。没有该轮完成事件。记录的 `exit_code=null` 是清理前的 poll，源码会向仍存活的子进程组发 SIGKILL，无法据此证明所有曾派生的进程或工作都已停止。
- 旧适配器默认按 Room、席位、项目路径及 Codex home 复用线程，只有显式传入的 `task_id` 才参与线程键。实际 command wake 中的任务 ID 在会话键生成之后才从 Room 文本提取。历史线程的元数据为 `source=exec`，最初的 cwd 还是旧路径。旧状态在原生事件出现前即写为 `running`，还会依赖桥接器心跳。
- 桌面与后台使用不同 app-server 进程，默认 app-server daemon 控制 socket 不存在。两次隔离探测中，后台存在当前原生进度时，桌面查询同一个线程、同一个 turn 却返回 `notLoaded / interrupted`。原后台完成后，同一 turn 可读为 `completed`。因此共用本地存储支持历史读取，但当前组合没有可验证的实时同步路径。官方 app-server 文档定义了连接内事件流，官方命令文档定义了本地聊天的深链接。

## 改动

- `mcp-server/server.mjs`、`delivery.mjs`、`task-status.mjs`：现有绑定席位与投递 ledger 关联任务 ID、请求 ID 和 Room 收据。提供按请求查询和取消，保留旧任务的只读查询。状态返回原生证据、最近事件时间、结果及可用的桌面入口。
- `adapters/native_runner.py`、`adapters/codex_dispatch.py`：已核对 Room 席位、请求哈希与收据的派单走独立任务执行器。每条任务只启动一次 `thread/start` 和 `turn/start`，落盘后脱离 wake 生命周期。取消只发送给记录的 turn。失联时用 `thread/read` 对账，不续写或重派不确定任务。原生错误只返回类别和可用的 HTTP 状态，不持久化原始诊断。
- `session_links.py`、`runtime.py`：仅在可交接时显示既有线程入口。运行管理器支持只重载 MCP，保留 Room、监听器、隧道和其它执行。
- 生产 MCP 已重载。Room ID 和另外三个受管进程的 PID 核对一致。已验证无认证返回 401，带认证的工具列表包含 `task_cancel`。没有对生产 Room 发送测试任务。

## 隔离验收

| 项 | 结果 |
| --- | --- |
| A 正常派单 | 隔离 Room → MCP → 实际 Codex，桌面端接口读到任务标题、输入和同一 turn 的结果。GUI 侧栏与实时进展为 `NOT_VERIFIED`。 |
| B 续接 | 桌面端接口在同一线程追加真实 turn，并凭上一轮上下文复述 `SILVER-MAPLE-921`。GUI 点击和输入框操作为 `NOT_VERIFIED`，桌面自动化工具拒绝控制当前应用。 |
| C 幂等 | 重复请求及 MCP 重启后的重试得到同一个 Room 消息 ID。独立执行记录和原生 turn 各一份。 |
| D 长任务 | 实际 shell 延迟 190 秒，派单后 204.7 秒收到原生终态和 `BLUE-PINE-641`。 |
| E 重启与断联 | 长任务运行时重启隔离 MCP，任务继续且无重复执行。复制独立任务记录并模拟终态写入丢失，从原线程和 turn 对账恢复结果。另有回归测试确认单独读取到 `interrupted` 时保留 `unknown`。 |
| F 取消与失败 | 真实 turn 收到 interrupt 后返回原生 interrupted；另用隔离 Codex home 和本地故障 provider，收到原生 failed。 |
| G 会话隔离 | 两个独立 Room、工作目录和 Codex home 复用相同任务 ID、请求 ID，线程仍不同。后台 turn 执行中第二个 app-server 的 resume 被原生 writer lock 拒绝。 |

Python 19 项及 Node 38 项均通过。Python 集成测试用生产同款 SharedNet 源码构建指定 `SHAREDNET_BIN`，PATH 中发行版缺少该测试需要的 `local` 子命令。

桌面入口示例为 `codex://threads/01a1c3d6-3e23-74a0-8bb4-46db0ffff410`，对应 `TASK-SHAREDNET-DEMO-NORMAL`。正式任务通过 `task_status` 获取入口。完整 SharedNet local 服务仍使用内存 Room，服务退出不能恢复 Room 历史。已持久化的 Codex 任务可按记录查询。原生进程和桥接器同时消失且无权威终态时，结果保留为 unknown。

## 回滚

在启动环境设置 `MCP_TRACKED_CODEX=0`，然后按 MCP README 只重载 MCP。新消息回到原派单路径。已派出的独立任务和已有记录保留。股票任务未重派或续接。

## 桌面执行后续修复

后续加入按请求选择的 `executor: "desktop"`。桌面端会唤醒已持久化到
原生队列的消息。创建线程的进程先退出，避免它自己消费消息。实际探针
发现只在 `thread/start` 传入权限会让桌面恢复时改用默认权限，因此在
入队前调用 `thread/settings/update` 并核对原生记录中只读、禁网、
禁止审批的权限。桌面唤醒入口来自实际安装的 build 25679，版本不匹配
时停止桌面派单。CLI 队列功能有官方文档，具体唤醒入口以本机版本为准。

隔离 Room 通过实际 MCP 派单 `TASK-SHAREDNET-DEMO-GUI`。Codex 桌面端
把它归到已有的 `Multi-agent` 项目，并读到同一轮的 `inProgress` 和
120 秒等待的进度。用户在实际 GUI 中确认侧栏与运行进度均可见。
线程 ID `01a1c3e8-86fe-7170-9a6e-df45c9646761`，派单 turn ID
`01a1c3e8-9277-7a63-ab7a-91e910bc4aa6`。桌面路径作为可选执行方式
已上线。现有后台路径仍提供运行中远程取消。桌面路径接管后，运行中取消
需要在原聊天执行，状态查询以原生终态为准。

用户随后在原聊天里通过 GUI 发出续聊，成功复述 `MAPLE-GUI-741`。
桌面原生接口核对同一线程中的两个已完成 turn。最新验证为 Python
21 项、Node 38 项通过，生产 MCP 已公布 `executor` 参数。
