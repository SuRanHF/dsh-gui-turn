import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, assertBrowserTrustFence, authorizeTurnRequest, isLoopbackHostname } from '../index.js';

function makeReq({ remoteAddress = '127.0.0.1', headers = {} } = {}) {
  return {
    socket: { remoteAddress },
    headers: { host: '127.0.0.1:49213', ...headers },
  };
}

function sendHttp({ port, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/gui-turn/turn', method: 'POST', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('isLoopbackHostname recognizes localhost, IPv6 loopback, and 127/8 only', () => {
  assert.equal(isLoopbackHostname('127.0.0.1'), true);
  assert.equal(isLoopbackHostname('127.0.0.42'), true);
  assert.equal(isLoopbackHostname('localhost'), true);
  assert.equal(isLoopbackHostname('[::1]'), true);
  assert.equal(isLoopbackHostname('evil.example'), false);
  assert.equal(isLoopbackHostname('127.0.0.1.evil.example'), false);
  assert.equal(isLoopbackHostname('192.168.1.1'), false);
  assert.equal(isLoopbackHostname(''), false);
});

test('authorizeTurnRequest enforces Host/Origin/Sec-Fetch-Site fence and fail-closed token/DSH admission', () => {
  const token = 'test-launch-token-32-bytes';

  // Valid loopback + Bearer token without Origin (curl/Node caller)
  assert.deepEqual(
    authorizeTurnRequest(makeReq({ headers: { authorization: `Bearer ${token}` } }), { token }),
    { via: 'bearer' },
  );

  // Valid loopback + Bearer token + matching Origin
  assert.deepEqual(
    authorizeTurnRequest(
      makeReq({ headers: { authorization: `Bearer ${token}`, origin: 'http://127.0.0.1:49213', 'sec-fetch-site': 'same-origin' } }),
      { token },
    ),
    { via: 'bearer' },
  );

  // Non-loopback socket -> 403
  assert.throws(
    () => assertBrowserTrustFence(makeReq({ remoteAddress: '192.168.1.50', headers: { authorization: `Bearer ${token}` } })),
    (err) => err.status === 403 && err.code === 'forbidden',
  );

  // DNS rebinding Host: evil.example even with valid Bearer token -> 403
  assert.throws(
    () => authorizeTurnRequest(makeReq({ headers: { host: 'evil.example:49213', authorization: `Bearer ${token}` } }), { token }),
    (err) => err.status === 403 && err.code === 'forbidden',
  );

  // Cross-site Sec-Fetch-Site even with valid Bearer token -> 403
  assert.throws(
    () => authorizeTurnRequest(makeReq({ headers: { 'sec-fetch-site': 'cross-site', authorization: `Bearer ${token}` } }), { token }),
    (err) => err.status === 403 && err.code === 'forbidden',
  );

  // Mismatched Origin -> 403
  assert.throws(
    () => authorizeTurnRequest(makeReq({ headers: { origin: 'http://evil.example', authorization: `Bearer ${token}` } }), { token }),
    (err) => err.status === 403 && err.code === 'forbidden',
  );

  // Opaque Origin: null -> 403
  assert.throws(
    () => authorizeTurnRequest(makeReq({ headers: { origin: 'null', authorization: `Bearer ${token}` } }), { token }),
    (err) => err.status === 403 && err.code === 'forbidden',
  );

  // Wrong Bearer token -> 401
  assert.throws(
    () => authorizeTurnRequest(makeReq({ headers: { authorization: 'Bearer wrong-token' } }), { token }),
    (err) => err.status === 401 && err.code === 'unauthorized',
  );

  // Missing token + unauthenticated connection.admit -> 401
  assert.throws(
    () => authorizeTurnRequest(makeReq(), { token, connection: { admit: () => ({ rejection: 401 }) } }),
    (err) => err.status === 401 && err.code === 'unauthorized',
  );

  // Missing token + non-owner DSH peer -> 403
  assert.throws(
    () => authorizeTurnRequest(makeReq(), { token, connection: { admit: () => ({ peer: { principal: { kind: 'guest' } } }) } }),
    (err) => err.status === 403 && err.code === 'forbidden',
  );

  // Missing token + owner DSH peer -> admitted
  assert.deepEqual(
    authorizeTurnRequest(makeReq(), { token, connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } }),
    { via: 'dsh-admit' },
  );

  // Missing token + legacy connection.requestRejection -> admitted only on undefined, fails otherwise
  assert.deepEqual(
    authorizeTurnRequest(makeReq(), { token, connection: { requestRejection: () => undefined } }),
    { via: 'dsh-request-rejection' },
  );
  assert.throws(
    () => authorizeTurnRequest(makeReq(), { token, connection: { requestRejection: () => 403 } }),
    (err) => err.status === 403 && err.code === 'forbidden',
  );

  // Missing token + absent connection -> fail closed 401
  assert.throws(
    () => authorizeTurnRequest(makeReq(), { token, connection: undefined }),
    (err) => err.status === 401 && err.code === 'unauthorized',
  );
});

test('apply(ctx) publishes {origin, token} endpoint file and enforces HTTP auth end-to-end', async () => {
  const prevHome = process.env.DSH_HOME;
  const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-gui-turn-test-'));
  process.env.DSH_HOME = tmpHome;

  let mountedRoute = null;
  const cleanups = [];
  const server = http.createServer(async (req, res) => {
    if (!mountedRoute || req.url !== mountedRoute.path) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    await mountedRoute.handler(req, res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  try {
    let promptCalls = 0;
    const mockCtx = {
      logger: { warn() {}, info() {} },
      effect(fn) {
        const res = fn();
        if (typeof res === 'function') cleanups.push(res);
      },
      get() {
        return undefined;
      },
      inject(_deps, fn) {
        fn({
          ...mockCtx,
          webServer: {
            getOrigin: () => origin,
            register(route) {
              mountedRoute = route;
              return () => { mountedRoute = null; };
            },
          },
          sessionController: {
            async create() { return { sessionId: 'sess-1' }; },
            async state() { return { cursor: 1 }; },
            async resolveAgent() {
              return {
                agent: {
                  ctx: {
                    tools: {
                      guard: () => () => {},
                      definitions: () => [{ name: 'bash' }],
                      restrict: () => () => {},
                    },
                  },
                },
              };
            },
            async prompt() { promptCalls += 1; },
            async wait() {
              return {
                reason: 'completed',
                output: {
                  truncated: false,
                  records: [{
                    type: 'event',
                    event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok-from-gui' }] } } },
                  }],
                },
              };
            },
          },
          workspaceRegistry: { list: () => [] },
        });
      },
    };

    apply(mockCtx);

    const epPath = join(tmpHome, 'gui-turn.endpoint.json');
    let endpoint = null;
    for (let i = 0; i < 40; i += 1) {
      try {
        endpoint = JSON.parse(readFileSync(epPath, 'utf8'));
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    assert.ok(endpoint, 'gui-turn.endpoint.json was published');
    assert.equal(endpoint.origin, origin);
    assert.equal(typeof endpoint.token, 'string');
    assert.ok(endpoint.token.length >= 32);

    const payload = JSON.stringify({ prompt: 'hello' });

    // 1. Unauthenticated request -> 401
    const unauth = await sendHttp({
      port,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      body: payload,
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json?.ok, false);

    // 2. DNS rebinding Host even with valid token -> 403
    const rebind = await sendHttp({
      port,
      headers: {
        host: `evil.example:${port}`,
        authorization: `Bearer ${endpoint.token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
      body: payload,
    });
    assert.equal(rebind.status, 403);

    // 3. Cross-site Sec-Fetch-Site even with valid token -> 403
    const crossSite = await sendHttp({
      port,
      headers: {
        'sec-fetch-site': 'cross-site',
        authorization: `Bearer ${endpoint.token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
      body: payload,
    });
    assert.equal(crossSite.status, 403);

    // 4. Authenticated request with valid Bearer token -> 200
    const okRes = await sendHttp({
      port,
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
      body: payload,
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json?.ok, true);
    assert.equal(okRes.json?.value?.finalText, 'ok-from-gui');
    assert.equal(promptCalls, 1);
  } finally {
    for (const dispose of cleanups) {
      try { await dispose(); } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
