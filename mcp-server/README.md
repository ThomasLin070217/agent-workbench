# SharedNet MCP

使用固定版本 `@modelcontextprotocol/sdk` 1.32.2；`npm ci` 安装，`npm start` 独立启动。建议由 `../start-brain.sh` 统一管理。

地址为 `http://127.0.0.1:3002/mcp`，`MCP_PORT` 可覆盖。`GET /health` 返回服务标识与管理实例标识，管理器用它验证启动结果。

- `room_say({message, request_id, seat?})`：发送消息；精确 `@codex` 等 mention 唤醒 worker。
- `room_read({count?, seat?})`：读取最新消息，默认 20，范围 1–200。
- 配置 `SHAREDNET_SEAT` 时固定为该席位，禁止参数冒用其他席位。启动脚本始终设置独立 brain seat。
- `SHAREDNET_CWD` 指向管理器隔离的 Room 工作目录；手工启动时默认为项目目录。
- `SHAREDNET_BIN`、`SHAREDNET_BASE_URL`、`SHAREDNET_API_KEY`、`XDG_STATE_HOME`、`XDG_CONFIG_HOME` 由启动器传入。手工启动需使用相同 generation 下的配置与 local env；不要使用旧 seat 示例。
- `MCP_ALLOWED_ORIGINS` 是逗号分隔的浏览器 Origin 允许列表，默认空；无 Origin 的服务端请求不受此项限制。
- CLI 使用 argv 数组，无 shell；30 秒超时，输出合计最多 2 MiB。错误作为 `isError:true` 返回。

## 会话与重启

每个 POST 新建 Server 与 StreamableHTTPServerTransport，`sessionIdGenerator: undefined`，`enableJsonResponse: true`。这是无会话模式，不签发或维护 `Mcp-Session-Id`，GET/DELETE `/mcp` 返回 405。重启后无需恢复服务端 session；添加内存 session 会引入重启失效问题。

测试覆盖 initialize、tools/list、独立 brain 读写、参数拒绝、MCP 单独重启及附带旧 session header 的继续调用。ChatGPT 的 “Session terminated” 仍需结合客户端、ngrok 和当时日志诊断；此次没有重连线上 ChatGPT，不能宣称该提示已解决。隧道 URL 改变时要更新客户端配置。

参考：[SDK 无会话说明](https://ts.sdk.modelcontextprotocol.io/v2/api/%40modelcontextprotocol/node/streamableHttp.html)、本地已安装的 1.32.2 SDK 源码。`smoke-results.json` 是原有历史记录，不代表本次测试结果。

## 认证与本机授权

HTTP 入口强制认证。`runtime.py` 优先使用 `MCP_AUTH_TOKEN`，否则从
`~/.config/agent-workbench/mcp.token` 读取或生成 0600 文件；也可用
`MCP_AUTH_TOKEN_FILE` 指定路径。密钥不打印、不提交，重启保持不变。

ChatGPT 网页连接不提供任意 Bearer Header 输入框，因此配置
`MCP_PUBLIC_URL=https://你的固定域名` 启用标准 OAuth 授权码 + PKCE。
OAuth 客户端和已授权令牌保存在 `~/.config/agent-workbench/oauth.json`（0600），
支持重启、过期、刷新及撤销。授权码一次性、5 分钟有效；授权请求 10 分钟有效。
仅允许 ChatGPT 官方回调，权限限定当前服务绑定的 Room。

在 ChatGPT 中创建 OAuth 连接后，浏览器显示本机确认请求编号。
核对确实是自己发起的连接，再在 Mac 运行：

```sh
python3 approve-mcp.py 浏览器显示的请求编号
```

该命令仅向本机发送管理员 Token；不在网页或聊天中粘贴密钥。
网页自动返回 ChatGPT，之后由 OAuth 自动携带和更新访问令牌。
原来采用“无认证”的旧插件不会自动变成 OAuth；应使用新的已授权连接。

未经认证的 MCP 调用和健康接口返回 401。仅公开 OAuth 发现、注册和授权页面；
注册本身不能读取 Room 或派单。ngrok 请求内容记录默认关闭。
公网域名改变时需重新配置 issuer 和连接；不能悄悄复用旧授权记录。

## Room 生命周期边界

MCP 单独重启保留 OAuth 授权及原 Room。SharedNet 的 local 后端目前仍是内存存储；
如果该进程退出，启动器会拒绝删除原 generation 或自动新建 Room，要求明确恢复。
本次没有实现整个 Room 后端的持久化。匿名 OAuth 注册草稿会回收，已授权客户端保留。

## 派单重试与断线

每条新消息必须有唯一 `request_id`（建议 UUID；8–128 位字母、数字、短横线或下划线）。
同一次任务的重试必须保持编号和正文完全相同。
去重范围是固定运行实例（手动启动时为工作目录）和发送席位；升级/重启需保持这些设置，
不要跨席位复用编号，也不要更换实例标识来绕过未确认的发送。相同编号成功后返回原始 Room 回执；
并发重复、断线或 MCP 重启不会重新派发。编号绑定不同正文会拒绝。

发送意图在调用 SharedNet 前写入独立 SQLite 记录（WAL，FULL synchronous，0600）。
默认 `.state/mcp-delivery.sqlite3`，可用 `MCP_DELIVERY_DB` 指定；不要删除它来重试。
若服务在发出后、收到结果前中断，记录保留为不确定，必须先读取 Room 核对，
不能换新编号盲目重发。本机制保证同一编号不会自动重复调用；它不声称分布式“恰好一次”。

升级后需在 ChatGPT 的已授权 SharedNet 连接中刷新工具，使其获得新的必填参数。
旧调用缺少编号时会明确拒绝，绝不会偷偷派单。GUI 入口继续使用其原有请求编号机制。

## 本地执行进程异常

原生执行器将会话锁传给实际 Harness 进程。即使监督它的适配器被强制退出，
Harness 存活期间仍阻止另一个任务同时进入该会话；退出后可继续原 Session。
“正在忙”统一返回可重试状态（75），超时返回 124 并保留失败阶段和会话编号。
任务结果不确定时仍需核对执行会话，不能凭进程退出就认定工作未发生。

## Codex 任务状态

派单正文写一个稳定的编号，例如 `@codex TASK-STOCK-001 ...`，后续追问沿用它。
刷新 ChatGPT 插件工具后，可在原聊天用 `task_status({task_id: "TASK-STOCK-001"})` 查询。
状态取自当前 Room 的 Codex 执行记录。执行进程每约 5 秒更新心跳，超过 20 秒
没有心跳则显示未知。超时或执行失败显示阻塞。待复核表示执行轮次返回，
实际交付内容要结合 Room 回报检查。没有执行记录时显示未知。

执行轮次成功返回后沿用 SharedNet 的 Room 回报路径，并在回报前标注任务编号与待复核状态。
聊天主动推送需要另行接入 MCP Events 和订阅。直接在桌面手工开始的轮次不经过此执行器。

## Codex 派单与接续

在绑定 brain 席位的 MCP 中，`room_say` 用 `@codex TASK-…` 派单。每条消息只含一个不同的任务 ID，并附固定的 `request_id`。同一请求重试时复用原内容和编号。Room 收据只证明消息送达。桥接器用 Room 席位、消息和本地投递记录校验派单，每次派单建立一条独立的 Codex 原生线程。

- `task_status({task_id, request_id?})` 返回 Room 序号、工作目录、线程与 turn ID，以及带来源和时间的状态。若同一任务 ID 关联多次派单，请指定请求 ID。结果从该 turn 持久化，查询无需依赖 Room 的结果消息。
- `task_cancel({task_id, request_id})` 写入取消意图。已经开始的任务由执行器调用 `turn/interrupt`，以原生终态区分取消与抢先完成。若原生执行失联，查询可能保留 `unknown`。
- `delivered` 表示有 Room 收据，`queued` 和 `starting` 表示桥接器已接手，`accepted` 表示已有原生 turn ID。原生进度事件才会进入 `running`。桥接记录的 `updated_at` 可以因心跳更新，`last_event_at` 和 `evidence_source` 记录最近的状态证据。
- 终态的 `desktop_url` 指向同一条本地聊天。macOS 可用 `open 'codex://threads/<native_session_id>'` 打开；任务标题是 `TASK-…`。使用其他 `CODEX_HOME` 的线程不生成当前桌面端入口。现有桌面端测试只证明完成后的原生历史可读及接口续接，运行中的桌面进度仍不同步。
- 回滚入口是设置 `MCP_TRACKED_CODEX=0` 并仅重载 MCP，已启动的独立任务继续运行。维护时从项目目录执行 `set -a; source ./agents.env; set +a; python3 runtime.py reload-mcp`。该命令保留 Room、serve 和隧道，仅重启原管理实例的 MCP 进程。

### 在 Codex 项目侧栏运行

本机 ChatGPT 派单入口默认在 Codex 桌面运行。普通派单可省略 `executor`。

```json
{"message":"@codex TASK-EXAMPLE 请检查当前项目的测试。","request_id":"dispatch-example-01"}
```

桌面端会在工作目录对应的项目里运行原生聊天。可以在任务运行时打开
`task_status` 返回的链接，完成后在同一个聊天继续。单次需要后台运行时，
传 `executor: "headless"`。其它实例可设置 `MCP_CODEX_EXECUTOR=desktop`
启用此默认值。

桌面路径已针对本机桌面 build 25679 验证。派单会保存并核对只读、
禁网及禁止审批的线程权限。桌面版本或持久化权限不匹配时停止派单。
任务还在队列时可从 MCP 取消。任务一旦由桌面接管，若返回
`cancel_requires_desktop`，在原聊天点停止，再用 `task_status` 核对终态。

### 指定桌面对话的项目归属

先调用 `codex_projects({})`，从返回的本地项目中选择 `project_id`。
这里的 ID 对应 Codex 桌面侧栏的本地项目。指定项目的派单示例如下。

```json
{"message":"@codex TASK-PLACEMENT 请检查当前项目的测试。","request_id":"placement-example-01","executor":"desktop","project_id":"从 codex_projects 返回值复制的 ID"}
```

放到 Ungrouped 时显式传 JSON `null`。

```json
{"message":"@codex TASK-UNGROUPED 请检查当前项目的测试。","request_id":"placement-example-02","executor":"desktop","project_id":null}
```

省略 `project_id` 时沿用按工作目录分组的行为。此参数仅适用于跟踪中的
桌面 Codex 派单。重试必须保持相同的参数，包括原先省略、`null` 或具体 ID。
投递记录升级会保留历史请求的默认行为。

本机版本需要先在目标聊天执行一轮 READY 登记，使其进入侧栏，随后创建
独立的归属设置聊天，通过桌面自带的 `move_thread_to_project` 工具调整侧栏。
设置聊天使用 `on-request`，审批由桌面正常处理。目标任务聊天使用 `never`。
桥接器核对归属和目标线程权限后，才将任务正文入队。此流程会多用两轮
简短模型调用，设置聊天保留供检查。
`task_status` 中的 `project_assignment_status` 表示设置进度，正式任务的
`turn_id` 与归属设置轮次分别记录。设置失败或五分钟内未确认时，任务正文
保持未启动状态，可通过 `project_assignment_url` 检查设置对话，
`desktop_url` 则指向正式任务聊天。

### 指定新建或续接对话

`room_say` 的 `thread_id` 可选。省略或传 `null` 时创建新对话，填本地 Codex
对话的 UUID 时，将消息追加到该对话的原生队列。接着当前对话时填写当前
Codex 对话的 ID，续接其他对话时填写对应 ID。ID 可从此前派单的
`task_status.native_session_id` 或 `codex://threads/<id>` 链接取得。

```json
{"message":"@codex TASK-CONTINUE 请基于此前的方案继续。","request_id":"continue-example-01","executor":"desktop","thread_id":"11111111-1111-4111-8111-111111111111"}
```

示例 UUID 需替换成实际目标 ID。每条新消息使用新的 `request_id`，重试同一
条消息时复用原 ID、正文及目标。重试更换目标会返回错误。`thread_id: null`
与省略参数均表示新建，二者在重试时等价。UUID 大小写会统一为小写。

续接使用目标对话已有的历史、项目归属、目录、标题和权限设置。忙碌时按
原生队列等待，状态中的 `turn_id` 只关联本次派单的消息。取消操作只针对
本次派单的队列项，桌面已经接管时仍使用原有的桌面停止流程。
已归档的目标会先恢复，再将消息入队。目标不存在或不可访问时返回阻塞状态。

已有对话续接使用 `executor: "desktop"`。`project_id` 用于新建对话，
与非空 `thread_id` 同时提供时返回错误。`task_status` 的 `conversation_mode`
区分 `new` 和 `continue`，续接时 `thread_id` 与 `native_session_id` 指向同一目标。
