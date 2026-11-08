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
