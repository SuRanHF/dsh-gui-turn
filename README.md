# dsh-gui-turn

**让任何本地进程借用「DeepSeek Harness 桌面端」跑一整轮 agent 对话。**

一个开关式的 DSH 插件：在桌面 App 内部挂一条 loopback HTTP 路由，外部脚本把 `prompt` 递进来，插件用 App 自己的 `sessionController` 驱动一轮，回答直接出现在桌面界面里，同时也以 `finalText` 返回给调用方。

> English: bring external processes into the DeepSeek Harness desktop app — one loopback route that runs a full agent turn with per-turn persona, per-turn MCP servers, and a fail-closed tool allow-list. See [README.en.md](./README.en.md).

---

## 它解决什么问题

桌面端 App 的 `/api/*` 命名空间对进程外调用一律 `401`：页面 token 是启动时注入的，外部进程拿不到。于是「QQ 机器人 / 定时脚本 / 本地小工具想用桌面端那套已经配置好的模型、人设和工具」这件事，直接调 HTTP 走不通。

在 App 进程内部做同样的事不需要任何 token。这个插件就是那道门：**外部门槛降到一条本地路由，内部走原生服务。**

```
外部进程 (bot / 脚本 / CLI)
        │  POST http://127.0.0.1:<port>/gui-turn/turn
        ▼
┌──────────────────────────────────────────┐
│ DeepSeek Harness 桌面端（主进程）          │
│                                          │
│  dsh-gui-turn                            │
│    ├─ 注入 systemPrompt 段落（本轮人设）    │
│    ├─ 起 N 个 MCP client（本轮工具）        │
│    ├─ restrict() 只放行白名单工具           │
│    ├─ sessionController.prompt() → wait() │
│    └─ finally 全部 dispose（零残留）        │
│                                          │
│  回答同时出现在界面里，并作为 finalText 返回 │
└──────────────────────────────────────────┘
```

## 特性

- **一轮一清理**：人设段落、MCP 连接、工具白名单全部挂在同一个 agent context 上，`finally` 里反向 dispose，超时和异常路径也不例外，会话之间不串味。
- **工具默认不放行**：不给 `allowedTools` 时，只有本轮 `mcpServers` 注册的工具可见；桌面端全局工具（shell、文件、插件管理……）一律被 `restrict()` 屏蔽。给机器人用的时候，这一步是安全底线。
- **人设按轮注入**：`systemPrompt` 作为 order 120 的系统提示段落加进去，带 `interpolate: false`，不会触发模板展开。
- **MCP 即插即用**：`mcpServers` 每项直接映射成 `dsh-mcp-client` 的配置（stdio 或 URL 皆可），本轮结束后连接随之关闭。
- **端点自动发现**：插件把 `{origin, pid, at}` 写进 `$DSH_HOME/gui-turn.endpoint.json`，App 重启换端口也不需要改配置。
- **只认 loopback**：非 `127.0.0.1` / `::1` 的调用直接 `403`；带 `Origin` 头且与 App 同源不符的跨站请求同样拒绝。

## 安装

1. 克隆到任意目录：

   ```bash
   git clone https://github.com/SuRanHF/dsh-gui-turn.git
   ```

2. 在你的 DSH profile 的 `cordis.patch.yml` 里挂上它（用绝对路径）：

   ```yaml
   - insert:
       - id: dsh-gui-turn
         name: "file:///C:/path/to/dsh-gui-turn/index.js"
   ```

   也可以放进 profile 的 `node_modules` 后用包名 `dsh-gui-turn` 引用。

3. 重启桌面端。启动后应该能看到：

   ```json
   // $DSH_HOME/gui-turn.endpoint.json
   { "origin": "http://127.0.0.1:49213", "pid": 12345, "at": "2026-01-01T00:00:00.000Z" }
   ```

## API

### `POST /gui-turn/turn`

请求体上限 4 MiB，必须是 JSON。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | ✅ | 本轮用户输入，空白字符串会被拒 |
| `sessionId` | string | | 指定已有会话；不传则新建一个（响应里 `created: true`） |
| `cwd` | string | | 新建会话时用来匹配已注册的 Workspace；匹配不到则作为 `cwd` |
| `agentPreset` | string | | 新建会话时使用的 agent preset |
| `systemPrompt` | string | | 本轮人设，作为系统提示段落注入 |
| `mcpServers` | array | | 本轮临时挂载的 MCP 服务，见下表 |
| `allowedTools` | string[] | | 全局工具白名单，支持 `*`、`prefix*`、精确名；默认只放行本轮 MCP 工具 |
| `timeoutMs` | number | | 等待回答的时长，`1000`–`1800000`，默认 `600000` |

`mcpServers[]` 每项映射到 `dsh-mcp-client` 的配置：

| 字段 | 说明 |
| --- | --- |
| `serverName` | ✅ 服务名，会出现在工具名 `mcp__<serverName>__<tool>` 里 |
| `transport` | `stdio` 或 HTTP 传输名 |
| `command` / `args` | stdio 启动命令 |
| `url` | 远程 MCP 端点 |
| `env` | 子进程环境变量 |
| `toolCallTimeoutMs` | 单次工具调用超时 |

### 响应

```jsonc
{
  "ok": true,
  "value": {
    "sessionId": "...",
    "created": false,
    "personaApplied": "system",      // system | none
    "allowedToolsApplied": ["mcp__sing__sing"],
    "restrictDebug": { "globalCount": 21, "allowedCount": 1, "visibleAfter": ["..."] },
    "toolsApplied": ["sing"],
    "toolsFailed": [],
    "toolErrors": [],
    "reason": "completed",
    "truncated": false,
    "finalText": "本轮最后一条 assistant 文本"
  }
}
```

失败时返回 `{ "ok": false, "error": { "code": "...", "message": "..." } }`：

| code | HTTP | 触发条件 |
| --- | --- | --- |
| `bad-request` | 400 | 体过大 / 非 JSON / `prompt` 为空 |
| `forbidden` | 400 | 非 loopback 调用或跨源请求 |
| `method-not-allowed` | 405 | 非 POST |
| `session/agent-unavailable` | 400 | 会话拿不到 agent context |
| `gateway/internal` | 500 | 其他内部异常 |

## 例子

最小调用（沿用该会话已有配置，无额外人设和工具）：

```bash
ORIGIN=$(node -p "require(process.env.DSH_HOME + '/gui-turn.endpoint.json').origin" )
curl -s "$ORIGIN/gui-turn/turn" \
  -H 'content-type: application/json' \
  -d '{"prompt":"用一句话说明这个仓库干什么"}'
```

带人设 + 一个 MCP 工具 + 白名单（典型机器人用法）：

```jsonc
{
  "prompt": "帮我把这句话改得更自然一点",
  "cwd": "C:/Users/me/Documents/work",
  "systemPrompt": "你是这个工作区里的助手，回答简短，不要客套。",
  "mcpServers": [
    {
      "serverName": "memory",
      "transport": "stdio",
      "command": "node",
      "args": ["C:/tools/memory-mcp.js"],
      "env": { "DATA_DIR": "C:/data/memory" },
      "toolCallTimeoutMs": 30000
    }
  ],
  "allowedTools": ["mcp__memory__*"],
  "timeoutMs": 120000
}
```

完整示例见 [`examples/`](./examples)：`node-turn.mjs`（Node 调用 + 端点发现）和 `curl.ps1`。

## 安全模型

- **只有本机**：`remoteAddress` 必须是 `127.0.0.1` / `::1`，否则 `403`。不要把它反代到公网。
- **跨站拒绝**：请求带 `Origin` 且不等于 App 自身 origin 时直接拒绝，避免浏览器页面顺手打你一枪。
- **工具最小可见**：不传 `allowedTools` 就只给本轮的 MCP 工具。桌面端那些能执行命令、读文件、改插件的全局工具，不会因为一条 curl 就被交给调用方。
- **无残留**：本轮注入的一切都在 `finally` 里释放，异常和超时路径同样释放。

## 已知限制

- **只适用于桌面端**：依赖 `webServer`、`sessionController`、`workspaceRegistry` 三个服务，headless / CLI profile 没有 `webServer`，挂上不会注册路由。
- **紧跟内部 API**：用到 `sessionController.resolveAgent`、`tools.restrict`、`systemPrompt.section` 等非公开接口，DSH 大版本升级可能需要跟着改。
- **MCP 客户端来自安装目录**：`@deepseek-ai/dsh-mcp-client` 从 `resources/app.asar/dsh/node_modules` 动态加载，自定义安装路径需要设 `DSH_INSTALL_DIR`。
- **一次一轮**：`mode: 'queue'`，同一会话并发进来会排在队列里。

## License

MIT © 2026 SuRanHF
