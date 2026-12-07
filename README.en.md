# dsh-gui-turn

**Let any local process run a full agent turn inside the DeepSeek Harness desktop app.**

A tiny DSH plugin that mounts one loopback HTTP route inside the desktop app. Your script posts a `prompt`, the plugin drives a real turn through the app's own `sessionController` — the answer shows up in the desktop UI and comes back as `finalText`.

> 中文说明见 [README.md](./README.md)。

> Companion project: Looking for a full multi-bot QQ Agent Hub (OneBot v11, human-like chat bubbles/mood/memory, and 6 optional plugins) that natively drives `dsh-gui-turn`? See **[SuRanHF/qq-agent-hub](https://github.com/SuRanHF/qq-agent-hub)** (`dsh` engine supports `dsh-gui-turn` v1.1.0 Bearer auth out of the box).

## Why

The desktop app's `/api/*` namespace answers `401` to outside processes: the page token is injected at boot and never leaves the renderer. So a bot, cron job, or local tool that wants to reuse the model, persona and tools already configured in the desktop app cannot simply call HTTP.

Inside the app the same work needs no token at all. This plugin is that door: local route outside, native services inside.

```
external process  ->  POST /gui-turn/turn  ->  dsh-gui-turn
                                                 |-- inject systemPrompt section (per-turn persona)
                                                 |-- start N MCP clients (per-turn tools)
                                                 |-- restrict() to an allow-list
                                                 |-- sessionController.prompt() -> wait()
                                                 '-- dispose everything in finally
```

## Features

- **One turn, one scope.** Persona section, MCP connections and the tool allow-list all attach to the same agent context and are disposed in reverse order inside `finally` — timeout and error paths included. Nothing leaks between conversations.
- **Tools denied by default.** Without `allowedTools`, only the tools registered by this turn's `mcpServers` stay visible; the app's global tools (shell, files, plugin manager, …) are masked by `restrict()`.
- **Per-turn persona.** `systemPrompt` is added as a system prompt section at order 120 with `interpolate: false`.
- **MCP on demand.** Each `mcpServers` entry maps straight onto `dsh-mcp-client` config (stdio or URL) and is torn down when the turn ends.
- **Endpoint discovery & secret.** The plugin writes `{origin, token, pid, at}` (`0600`) to `$DSH_HOME/gui-turn.endpoint.json`, so restarts on a new port need no reconfiguration.
- **Browser-trust fence + dual admission.** Requests must pass loopback socket, loopback `Host` (DNS-rebinding defense), `Sec-Fetch-Site`, and same-authority `Origin` checks (`403` otherwise), and then present either the per-launch 32-byte Bearer `token` or an authenticated DSH `connection.admit` / `requestRejection` owner session (`401`/`403` fail-closed).

## Install

### From npm (recommended)

```bash
dsh plugin --profile desktop add dsh-gui-turn
```

Or install it as a profile dependency and mount by package name:

```bash
npm i dsh-gui-turn
```

```yaml
- insert:
    - id: dsh-gui-turn
      name: "dsh-gui-turn"
```

### From source (for hacking on it)

```bash
git clone https://github.com/SuRanHF/dsh-gui-turn.git
```

Then mount it by absolute path in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-gui-turn
      name: "file:///C:/path/to/dsh-gui-turn/index.js"
```

Restart the desktop app, then confirm the endpoint file exists:

```json
{ "origin": "http://127.0.0.1:49213", "token": "<per-launch-token>", "pid": 12345, "at": "2026-01-01T00:00:00.000Z" }
```

## API

### `POST /gui-turn/turn`

JSON body, 4 MiB max.

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `prompt` | string | ✅ | The user message for this turn |
| `sessionId` | string | | Reuse an existing session; omit to create one (`created: true`) |
| `cwd` | string | | For a new session: match a registered Workspace, else used as `cwd` |
| `agentPreset` | string | | Agent preset for a new session |
| `systemPrompt` | string | | Persona injected as a system prompt section |
| `mcpServers` | array | | MCP servers mounted for this turn only |
| `allowedTools` | string[] | | Global tool allow-list: `*`, `prefix*`, exact names; defaults to this turn's MCP tools only |
| `timeoutMs` | number | | Wait budget, `1000`–`1800000`, default `600000` |

`mcpServers[]` fields: `serverName` (required), `transport`, `command`, `args`, `url`, `env`, `toolCallTimeoutMs`.

### Response

```jsonc
{
  "ok": true,
  "value": {
    "sessionId": "...",
    "created": false,
    "personaApplied": "system",
    "allowedToolsApplied": ["mcp__sing__sing"],
    "restrictDebug": { "globalCount": 21, "allowedCount": 1, "visibleAfter": [] },
    "toolsApplied": ["sing"],
    "toolsFailed": [],
    "toolErrors": [],
    "reason": "completed",
    "truncated": false,
    "finalText": "the last assistant text of this turn"
  }
}
```

Errors: `{ "ok": false, "error": { "code", "message" } }` with codes `bad-request` (400), `unauthorized` (401), `forbidden` (403), `method-not-allowed` (405), `session/agent-unavailable` (400), `gateway/internal` (500).

## Example

```bash
ORIGIN=$(node -p "require(process.env.DSH_HOME + '/gui-turn.endpoint.json').origin")
TOKEN=$(node -p "require(process.env.DSH_HOME + '/gui-turn.endpoint.json').token")
curl -s "$ORIGIN/gui-turn/turn" \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $TOKEN" \
  -d '{"prompt":"Summarise this repository in one sentence"}'
```

See [`examples/`](./examples) for a Node client with endpoint discovery.

## Security model

- **Browser-trust fence (`403`)**: Loopback `remoteAddress` only, loopback `Host` header required (blocks DNS rebinding), `Sec-Fetch-Site` cross-site requests refused, and any `Origin` header must be an `http(s)` URL matching `Host` (rejects `Origin: null` and cross-origin callers).
- **Fail-closed identity (`401` / `403`)**: Local processes authenticate with the per-launch 32-byte `token` written (`0600`) to `$DSH_HOME/gui-turn.endpoint.json` (`Authorization: Bearer <token>`, compared via `timingSafeEqual`). Callers without an `Authorization` header are delegated to DSH `connection.admit(req)` (or `connection.requestRejection(req)` on older hosts) requiring an `owner` peer; absent `connection` fails closed (`401`).
- **Fail-closed tools & cleanup**: Global tools are denied unless allow-listed; every per-turn resource is disposed in `finally`. Do not reverse-proxy this route to the public internet.

## Limitations

- Desktop only — needs `webServer`, which headless/CLI profiles do not have.
- Tracks non-public internals (`sessionController.resolveAgent`, `tools.restrict`, `systemPrompt.section`); a major DSH upgrade may require changes.
- `@deepseek-ai/dsh-mcp-client` is loaded from the install tree; set `DSH_INSTALL_DIR` for custom layouts.
- One turn at a time per session (`mode: 'queue'`).

## License

MIT © 2026 SuRanHF
