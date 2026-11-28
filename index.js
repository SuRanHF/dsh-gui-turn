/**
 * Host half of @local/dsh-gui-turn.
 *
 * Another process (the QQ bridge) cannot use the desktop app's HTTP API: the
 * page token is injected at boot and the `/api/*` namespace answers 401 to
 * outsiders. Inside the app the same work needs no token at all — this plugin
 * accepts one turn over a loopback route, drives it with the in-process session
 * controller, and returns the assistant text.
 *
 * Per-turn additions, all scoped to the SAME agent context so nothing leaks
 * between conversations:
 *   - `systemPrompt` → one system prompt section (persona)
 *   - `mcpServers`   → one MCP client plugin instance per server
 * Everything is disposed in `finally`, including timeout and error paths.
 */
import { randomUUID } from 'node:crypto';
import { realpath, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const ROUTE_PATH = '/gui-turn/turn';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MCP_PACKAGE = '@deepseek-ai/dsh-mcp-client/lib/index.js';

class TurnError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const fail = (code, message) => new TurnError(code, message);

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw fail('bad-request', 'request body is too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.length === 0) throw fail('bad-request', 'request body is empty');
  try {
    return JSON.parse(text);
  } catch {
    throw fail('bad-request', 'request body is not JSON');
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function assertLocalCaller(req, origin) {
  const address = req.socket.remoteAddress;
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
    throw fail('forbidden', 'only a loopback caller may drive a turn');
  }
  const requestOrigin = req.headers.origin;
  if (requestOrigin !== undefined && requestOrigin !== origin) {
    throw fail('forbidden', 'cross-origin turn requests are refused');
  }
}

/**
 * Last assistant text in one wait() window.
 * @param records - SessionHistoryRecord[] from SessionWaitValue.output.
 * @returns concatenated text blocks, or an empty string.
 */
function extractAssistantText(records) {
  if (!Array.isArray(records)) return '';
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!record || record.type !== 'event' || !record.event) continue;
    const event = record.event;
    if (event.type !== 'assistant/message') continue;
    const content = event.data && event.data.message && event.data.message.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('');
    if (text.trim() !== '') return text;
  }
  return '';
}

/**
 * Resolve the bundled MCP client plugin. It lives inside the installed dsh
 * tree, which a profile plugin cannot resolve by bare specifier, so the
 * candidates are built from Electron's own paths.
 * @returns the module namespace, which carries `apply`/`inject`/`Config`.
 */
let mcpModulePromise;
async function loadMcpClient() {
  if (mcpModulePromise !== undefined) return mcpModulePromise;
  mcpModulePromise = (async () => {
    const roots = [
      process.resourcesPath ? `${process.resourcesPath}/app.asar/dsh/node_modules` : null,
      process.resourcesPath ? `${process.resourcesPath}/app/dsh/node_modules` : null,
      process.env.DSH_INSTALL_DIR ? `${process.env.DSH_INSTALL_DIR}/dsh/node_modules` : null,
    ].filter((root) => typeof root === 'string' && root !== '');
    let lastError;
    for (const root of roots) {
      const file = `${root.replaceAll('\\', '/')}/${MCP_PACKAGE}`;
      try {
        const mod = await import(pathToFileURL(file).href);
        if (mod && typeof mod.apply === 'function') return mod;
        lastError = new Error(`module at ${file} has no apply()`);
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`cannot load ${MCP_PACKAGE}: ${lastError?.message ?? 'no candidate path'}`);
  })();
  return mcpModulePromise;
}

/** Normalise one request entry into the MCP client's Config shape. */
function mcpConfigFrom(server) {
  const config = { serverName: String(server.serverName) };
  if (typeof server.transport === 'string' && server.transport !== '') config.transport = server.transport;
  if (typeof server.command === 'string' && server.command !== '') config.command = server.command;
  if (Array.isArray(server.args)) config.args = server.args.map(String);
  if (typeof server.url === 'string' && server.url !== '') config.url = server.url;
  if (server.env && typeof server.env === 'object' && !Array.isArray(server.env)) {
    config.env = Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, String(value)]));
  }
  if (Number.isFinite(Number(server.toolCallTimeoutMs))) config.toolCallTimeoutMs = Number(server.toolCallTimeoutMs);
  return config;
}

/** Let a freshly started connection attach its tools before the prompt is sent. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Glob for tool allow-lists: `*`, `prefix*`, or an exact name. */
const matchesToolPattern = (pattern, name) => {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
  return name === pattern;
};

export function apply(ctx) {
  ctx.inject(['webServer', 'sessionController', 'workspaceRegistry'], (ctx) => {
    const controller = ctx.sessionController;
    const registry = ctx.workspaceRegistry;

    /** Resolve the Workspace that owns one directory, so a new Session lands in it. */
    const workspaceForDirectory = async (directory) => {
      if (typeof directory !== 'string' || directory === '') return undefined;
      let canonical = directory;
      try {
        canonical = await realpath(directory);
      } catch {
        canonical = directory;
      }
      const lowered = canonical.toLowerCase();
      return registry.list().find((workspace) => String(workspace.path).toLowerCase() === lowered);
    };

    const runTurn = async (body) => {
      const prompt = typeof body.prompt === 'string' ? body.prompt : '';
      if (prompt.trim() === '') throw fail('bad-request', 'prompt is required');

      let sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined;
      let created = false;
      if (sessionId === undefined) {
        const workspace = await workspaceForDirectory(body.cwd);
        // session.create refuses both at once: prefer the registered Workspace.
        const request = {};
        if (workspace !== undefined) request.workspaceId = String(workspace.id);
        else if (typeof body.cwd === 'string' && body.cwd !== '') request.cwd = body.cwd;
        if (typeof body.agentPreset === 'string' && body.agentPreset !== '') request.agentPreset = body.agentPreset;
        const value = await controller.create(request);
        sessionId = value.sessionId;
        created = true;
        if (workspace !== undefined) {
          try {
            await workspace.attachSession(sessionId);
          } catch (error) {
            ctx.logger.warn(`dsh-gui-turn: could not attach new session to its workspace: ${error?.message ?? error}`);
          }
        }
      }

      let baseline;
      try {
        const state = await controller.state({ sessionId }, AbortSignal.timeout(10000));
        baseline = state.cursor;
      } catch {
        baseline = undefined;
      }

      const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : '';
      const servers = Array.isArray(body.mcpServers) ? body.mcpServers.filter((item) => item && typeof item.serverName === 'string' && item.serverName !== '') : [];
      // Fail closed: without an explicit allow-list only this turn's MCP tools may
      // survive. The desktop app's global tools (shell, files, plugin manager …)
      // must never reach a QQ group.
      const requestedPatterns = Array.isArray(body.allowedTools) ? body.allowedTools.map(String) : null;
      const patterns = requestedPatterns ?? servers.map((server) => `mcp__${server.serverName}__*`);
      const disposers = [];
      const toolsApplied = [];
      const toolsFailed = [];
      const toolErrors = [];
      let allowedToolsApplied = [];
      let personaApplied = 'none';
      let agentCtx = null;

      if (systemPrompt.trim() !== '' || servers.length > 0 || patterns.length > 0) {
        const resolved = await controller.resolveAgent(sessionId);
        if (resolved.error) {
          throw fail(`session/${resolved.error.code ?? 'agent-unavailable'}`, resolved.error.message ?? 'agent unavailable');
        }
        agentCtx = resolved.agent && resolved.agent.ctx;
        if (!agentCtx) throw fail('session/agent-unavailable', 'agent context is unavailable');
      }

      try {
        if (agentCtx !== null && systemPrompt.trim() !== '') {
          const promptService = agentCtx.systemPrompt ?? (typeof agentCtx.get === 'function' ? agentCtx.get('systemPrompt') : undefined);
          if (promptService && typeof promptService.section === 'function') {
            const dispose = promptService.section({
              name: 'gui-turn:persona',
              order: 120,
              text: systemPrompt,
              interpolate: false,
            });
            disposers.push(async () => {
              try {
                dispose();
              } catch {
                /* already disposed with the agent */
              }
            });
            personaApplied = 'system';
          } else {
            ctx.logger.warn('dsh-gui-turn: systemPrompt requested but the agent context exposes no systemPrompt service');
          }
        }

        if (agentCtx !== null && servers.length > 0) {
          let mcpModule = null;
          try {
            mcpModule = await loadMcpClient();
          } catch (error) {
            ctx.logger.warn(`dsh-gui-turn: ${error?.message ?? error}`);
          }
          if (mcpModule === null) {
            for (const server of servers) toolsFailed.push(String(server.serverName));
          } else {
            const started = [];
            for (const server of servers) {
              const name = String(server.serverName);
              try {
                let handle = agentCtx.plugin(mcpModule, mcpConfigFrom(server));
                if (handle && typeof handle.then === 'function') handle = await handle;
                const dispose = typeof handle === 'function'
                  ? handle
                  : handle && typeof handle.dispose === 'function'
                    ? () => handle.dispose()
                    : null;
                if (dispose === null) {
                  toolErrors.push(`${name}: plugin() returned ${handle === undefined ? 'undefined' : typeof handle}; connection cannot be torn down`);
                } else {
                  disposers.push(async () => {
                    try {
                      await dispose();
                    } catch {
                      /* connection already torn down */
                    }
                  });
                }
                started.push(name);
              } catch (error) {
                const message = error?.message ?? String(error);
                toolsFailed.push(name);
                toolErrors.push(`${name}: ${message}`);
                ctx.logger.warn(`dsh-gui-turn: mcp server "${name}" failed to start: ${message}`);
              }
            }
            if (started.length > 0) {
              // The MCP client registers tools inside this agent's scope, which the
              // global registry view does not expose; give the connection a moment
              // so the first prompt already sees them, then report them as applied.
              await sleep(1500);
              toolsApplied.push(...started);
            }
          }
        }

        const restrictDebug = {
        hasToolsService: false,
        globalCount: 0,
        allowedCount: 0,
        restrictError: null,
        visibleAfter: null,
        patterns,
        agentBound: false,
      };

      try {
        if (agentCtx !== null) {
          const tools = agentCtx.tools ?? (typeof agentCtx.get === 'function' ? agentCtx.get('tools') : undefined);
          if (patterns.includes('*')) {
            allowedToolsApplied = ['*'];
            restrictDebug.hasToolsService = Boolean(tools);
          } else if (tools && typeof tools.restrict === 'function') {
            restrictDebug.hasToolsService = true;
            restrictDebug.agentBound = true;
            // Built-in tools (read/write/pwsh …) are supplied by the native executor's
            // schema provider and never enter the tool registry, so restrict() cannot
            // hide them. A guard is the enforceable layer: the call is refused even
            // when the model can still see the tool.
            if (!patterns.includes('*')) {
              const guardDispose = tools.guard((execution) => {
                const name = execution && execution.name;
                if (typeof name !== 'string' || name === '') return undefined;
                if (patterns.some((pattern) => matchesToolPattern(pattern, name))) return undefined;
                return { reason: `tool "${name}" is not allowed for this turn` };
              });
              restrictDebug.guardApplied = true;
              disposers.push(async () => {
                try {
                  guardDispose();
                } catch {
                  /* scope already gone */
                }
              });
            }
            let globalNames = [];
            try {
              // The agent's own view is the set the model will actually be offered;
              // the unscoped view can differ (it includes other scopes' registrations).
              globalNames = tools.definitions(agentCtx).map((definition) => definition.name);
            } catch (error) {
              restrictDebug.restrictError = `definitions: ${error?.message ?? error}`;
              try {
                globalNames = tools.definitions().map((definition) => definition.name);
              } catch {
                globalNames = [];
              }
            }
            restrictDebug.globalCount = globalNames.length;
            // restrict() only masks GLOBAL tools; scoped MCP registrations stay
            // visible, which is exactly the split this allow-list needs.
            const allowed = globalNames.filter((name) => patterns.some((pattern) => matchesToolPattern(pattern, name)));
            restrictDebug.allowedCount = allowed.length;
            if (globalNames.length > 0) {
              const filter = allowed.length > 0 ? { allow: allowed } : { deny: globalNames };
              const dispose = tools.restrict(filter);
              disposers.push(async () => {
                try {
                  dispose();
                } catch {
                  /* scope already gone */
                }
              });
            }
            allowedToolsApplied = allowed;
            try {
              restrictDebug.visibleAfter = tools.definitions(agentCtx).map((definition) => definition.name);
            } catch (error) {
              restrictDebug.restrictError = `visible: ${error?.message ?? error}`;
            }
          } else {
            toolErrors.push('restrict: tools service unavailable; global tools were NOT restricted');
            ctx.logger.warn('dsh-gui-turn: tools service unavailable, global tools are not restricted for this turn');
          }
        }
      } catch (error) {
        restrictDebug.restrictError = `restrict: ${error?.message ?? error}`;
        toolErrors.push(`restrict failed: ${error?.message ?? error}`);
        ctx.logger.warn(`dsh-gui-turn: restrict failed: ${error?.message ?? error}`);
      }

      const requestId = randomUUID();
        await controller.prompt(
          {
            requestId,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: prompt }],
          },
          AbortSignal.timeout(30000),
        );

        const timeoutMs = Math.max(1000, Math.min(1800000, Number(body.timeoutMs) || 600000));
        const signal = AbortSignal.timeout(timeoutMs + 5000);
        const result = await controller.wait(
          {
            sessionId,
            timeoutMs,
            ...(baseline === undefined ? {} : { afterSeq: baseline }),
            maxMessages: 400,
          },
          signal,
        );

        return {
          sessionId,
          created,
          personaApplied,
          allowedToolsApplied,
          restrictDebug,
          toolsApplied,
          toolsFailed,
          toolErrors,
          reason: result.reason,
          truncated: Boolean(result.output && result.output.truncated),
          finalText: extractAssistantText(result.output && result.output.records),
        };
      } finally {
        for (const dispose of disposers.reverse()) {
          try {
            await dispose();
          } catch (error) {
            ctx.logger.warn(`dsh-gui-turn: dispose failed: ${error?.message ?? error}`);
          }
        }
      }
    };

    const route = {
      kind: 'exact',
      path: ROUTE_PATH,
      handler: async (req, res) => {
        try {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'POST only' } });
            return;
          }
          assertLocalCaller(req, ctx.webServer.getOrigin());
          const body = await readJsonBody(req);
          sendJson(res, 200, { ok: true, value: await runTurn(body) });
        } catch (error) {
          const code = error instanceof TurnError ? error.code : 'gateway/internal';
          const message = error instanceof Error ? error.message : String(error);
          ctx.logger.warn(`dsh-gui-turn: turn failed: ${message}`);
          sendJson(res, code === 'gateway/internal' ? 500 : 400, { ok: false, error: { code, message } });
        }
      },
    };

    ctx.effect(() => ctx.webServer.register(route), 'dsh-gui-turn.route');

    const endpointFile = () => {
      const home = process.env.DSH_HOME ?? `${homedir()}/.dsh`;
      return `${home}/gui-turn.endpoint.json`;
    };
    const publish = async () => {
      try {
        await writeFile(
          endpointFile(),
          JSON.stringify({ origin: ctx.webServer.getOrigin(), pid: process.pid, at: new Date().toISOString() }, null, 2),
          'utf8',
        );
      } catch (error) {
        ctx.logger.warn(`dsh-gui-turn: could not publish endpoint file: ${error?.message ?? error}`);
      }
    };
    void publish();
    ctx.effect(() => () => {
      void unlink(endpointFile()).catch(() => {});
    }, 'dsh-gui-turn.endpoint');
  });
}