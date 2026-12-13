import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from 'node:http';
import { once } from 'node:events';
import {
  connectOverCdpWithRetry,
  evaluateOverRawCdp,
  selectNewestRawCdpTarget,
} from "../src/native-cdp.mjs";

test("轻量 CDP 只选择同源页面和本机调试套接字", () => {
  const targets = [
    { type: "page", url: "https://target.test/old", webSocketDebuggerUrl: "ws://127.0.0.1:12345/old" },
    { type: "page", url: "https://outside.test/", webSocketDebuggerUrl: "ws://127.0.0.1:12345/outside" },
    { type: "page", url: "https://target.test/new", webSocketDebuggerUrl: "ws://127.0.0.1:12345/new" },
    { type: "page", url: "https://target.test/remote", webSocketDebuggerUrl: "ws://outside.test:12345/remote" },
  ];
  assert.equal(selectNewestRawCdpTarget(targets, "https://target.test", 12345), targets[2]);
  assert.equal(selectNewestRawCdpTarget(targets, "https://target.test", 54321), null);
});

test("轻量 CDP 仅发送一次有返回值的 Runtime.evaluate", async () => {
  const commands = [];
  class FakeWebSocket {
    listeners = new Map();
    constructor() { queueMicrotask(() => this.emit("open", {})); }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    emit(type, event) { this.listeners.get(type)?.(event); }
    send(raw) {
      const command = JSON.parse(raw);
      commands.push(command);
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({ id: command.id, result: { result: { value: { status: "already_signed" } } } }),
      }));
    }
    close() {}
  }
  const result = await evaluateOverRawCdp(12345, "https://target.test", "Promise.resolve(1)", {
    timeoutMs: 1000,
    retryDelayMs: 1,
    fetchImpl: async () => ({
      ok: true,
      json: async () => [{
        type: "page",
        url: "https://target.test/profile",
        webSocketDebuggerUrl: "ws://127.0.0.1:12345/page",
      }],
    }),
    WebSocketImpl: FakeWebSocket,
  });
  assert.deepEqual(result, { status: "already_signed" });
  assert.deepEqual(commands.map(({ method }) => method), ["Runtime.evaluate"]);
  assert.equal(commands[0].params.awaitPromise, true);
  assert.equal(commands[0].params.returnByValue, true);
});

test("原生浏览器调试端口冷启动时会重试直到连接成功", async () => {
  let attempts = 0;
  const endpoints = [];
  const expected = { connected: true };
  const chromium = {
    connectOverCDP: async (endpoint) => {
      endpoints.push(endpoint);
      attempts += 1;
      if (attempts < 3) throw new Error("ECONNREFUSED");
      return expected;
    },
  };
  assert.equal(await connectOverCdpWithRetry(chromium, 12345, {
    timeoutMs: 1000, attemptTimeoutMs: 50, retryDelayMs: 1,
  }), expected);
  assert.equal(attempts, 3);
  assert.deepEqual(endpoints, ["http://127.0.0.1:12345", "http://[::1]:12345", "http://127.0.0.1:12345"]);
});

test('raw CDP never replays a mutating expression after a lost reply',async()=>{
  let sends=0;
  class BrokenSocket {
    listeners=new Map();
    constructor(){queueMicrotask(()=>this.listeners.get('open')?.({}));}
    addEventListener(type,callback){this.listeners.set(type,callback);}
    send(){sends++;queueMicrotask(()=>this.listeners.get('close')?.({}));}
    close(){}
  }
  await assert.rejects(evaluateOverRawCdp(12345,'https://target.test','performAction()',{
    timeoutMs:100,retryDelayMs:1,WebSocketImpl:BrokenSocket,fetchImpl:async()=>({ok:true,json:async()=>[
      {type:'page',url:'https://target.test/profile',webSocketDebuggerUrl:'ws://127.0.0.1:12345/page'}],
    }),
  }),/禁止重新发送/);
  assert.equal(sends,1);
});

test("原生浏览器调试连接拒绝无效端口和连接器", async () => {
  await assert.rejects(() => connectOverCdpWithRetry({ connectOverCDP() {} }, 0), /参数无效/);
  await assert.rejects(() => connectOverCdpWithRetry({ connectOverCDP() {} }, 65536), /参数无效/);
  await assert.rejects(() => connectOverCdpWithRetry({}, 12345), /参数无效/);
});

test("原生浏览器调试连接在总时限内有界失败", async () => {
  let attempts = 0;
  await assert.rejects(() => connectOverCdpWithRetry({
    connectOverCDP: async () => { attempts += 1; throw new Error("ECONNREFUSED"); },
  }, 12345, {
    timeoutMs: 20,
    attemptTimeoutMs: 5,
    retryDelayMs: 5,
  }), /限定时间/);
  assert.ok(attempts >= 1);
  assert.ok(attempts <= 10);
});

test('CDP falls back to literal IPv6 loopback without changing the port', async () => {
  const endpoints = [];
  const connection = await connectOverCdpWithRetry({ connectOverCDP: async endpoint => {
    endpoints.push(endpoint);
    if (endpoint === 'http://127.0.0.1:12345') throw new Error('ECONNREFUSED');
    assert.equal(endpoint, 'http://[::1]:12345');
    return { connected: true };
  } }, 12345, { timeoutMs: 500 });
  assert.equal(connection.connected, true);
  assert.deepEqual(endpoints, ['http://127.0.0.1:12345', 'http://[::1]:12345']);
});

test('raw CDP discovers an IPv6-only server and still sends a mutation once', async t => {
  const requests = [], sockets = [], commands = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify([{ type: 'page', url: 'https://target.test/profile',
      webSocketDebuggerUrl: `ws://[::1]:${server.address().port}/page` }]));
  });
  server.listen({ host: '::1', port: 0, ipv6Only: true });
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  class Socket {
    listeners = new Map();
    constructor(url) { sockets.push(url); queueMicrotask(() => this.listeners.get('open')?.({})); }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    send(raw) {
      const command = JSON.parse(raw); commands.push(command);
      queueMicrotask(() => this.listeners.get('message')?.({ data: JSON.stringify({ id: command.id,
        result: { result: { value: 'observed' } } }) }));
    }
    close() {}
  }
  const port = server.address().port;
  assert.equal(await evaluateOverRawCdp(port, 'https://target.test', 'performAction()', {
    WebSocketImpl: Socket, timeoutMs: 1500, attemptTimeoutMs: 200,
  }), 'observed');
  assert.deepEqual(requests, ['/json/list']);
  assert.deepEqual(sockets, [`ws://[::1]:${port}/page`]);
  assert.equal(commands.length, 1);
});

test('raw CDP refuses remote debugger sockets and HTTP redirects during fallback', async () => {
  const endpoints = [];
  await assert.rejects(evaluateOverRawCdp(12345, 'https://target.test', 'performAction()', {
    timeoutMs: 15, retryDelayMs: 5,
    fetchImpl: async (url, options) => {
      endpoints.push(url); assert.equal(options.redirect, 'error');
      return { ok: true, json: async () => [{ type: 'page', url: 'https://target.test/',
        webSocketDebuggerUrl: 'ws://outside.test:12345/page' }] };
    }, WebSocketImpl: class { constructor() { assert.fail('must not connect to a remote socket'); } },
  }), /限定时间/);
  assert.ok(endpoints.every(endpoint => ['http://127.0.0.1:12345/json/list', 'http://[::1]:12345/json/list'].includes(endpoint)));
});

test("原生登录与检查器统一使用浏览器中性的 CDP 冷启动重试", async () => {
  for (const file of ["native-login.mjs", "native-browser-inspect.mjs"]) {
    const source = await fs.readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.match(source, /import \{[^}]*connectOverCdpWithRetry[^}]*\} from "\.\/native-cdp\.mjs"/);
    assert.match(source, /await connectOverCdpWithRetry\(chromium, port,/);
    assert.doesNotMatch(source, /chromium\.connectOverCDP\(/);
  }
});
