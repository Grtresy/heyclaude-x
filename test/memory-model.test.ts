import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import { memoryReady, validMemoryHello, type MemoryHello, type MemoryModelCode } from "../src/memory-model.js";
import { MEMORY_LIMITS, MemoryModelError, runMemoryModel, type MemoryModelEndpoint } from "../desktop/src/main/custom/memory/v2/remote.js";

const input = { role: "extract" as const, instructions: "Fixture procedure", material: "Fixture project material" };
const options = { valid: () => true, signal: new AbortController().signal };
const code = (expected: MemoryModelCode) => (error: unknown) =>
  error instanceof MemoryModelError && error.code === expected && error.message === expected;

async function mock(t: TestContext, respond: (hello: MemoryHello, ws: WebSocket, endpoint: MemoryModelEndpoint) => void) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint: MemoryModelEndpoint = {
    serverUrl: "ws://127.0.0.1:" + address.port, token: "test-tunnel-token", apiKey: "test-provider-key",
    authMode: "api-key", model: "test-01", apiBaseUrl: "http://127.0.0.1:1234/example",
  };
  const frames: string[] = [];
  server.on("connection", ws => {
    ws.on("message", data => {
      frames.push(data.toString());
      const msg = JSON.parse(data.toString());
      if (msg.type === "memory_hello") {
        assert.ok(validMemoryHello(msg));
        respond(msg, ws, endpoint);
      }
    });
  });
  return { endpoint, frames };
}

test("M0 legacy replies receive only the isolated probe, never project data, workspace or model key", async t => {
  const { endpoint, frames } = await mock(t, (_hello, ws) => ws.send(JSON.stringify({
    type: "error", code: "invalid_hello", fatal: true, message: "PRIVATE diagnostic",
  })));
  await assert.rejects(runMemoryModel(endpoint, input, options), code("unsupported"));
  assert.equal(frames.length, 1);
  assert.doesNotMatch(frames[0], /Fixture|workspace|session|test-provider-key|apiKey|instructions|material/);
});

test("M0 a changed model route or contract and an unmetered response fail closed before transmission", async t => {
  const differences = [
    { model: "other-model" }, { route: "other-url" }, { role: "consolidate" }, { id: "wrong-id" },
    { mode: "agent" }, { metering: null }, { maxOutputTokens: 10000 }, { maxCostUSD: 1.2 }, { tools: ["Bash"] },
  ];
  const { endpoint, frames } = await mock(t, (hello, ws, ep) => {
    ws.send(JSON.stringify({ ...memoryReady(hello, ep), ...differences.shift() }));
  });
  const n = differences.length;
  for (let i = 0; i < n; i++)
    await assert.rejects(runMemoryModel(endpoint, input, { ...options, maxCostUSD: 0.12 }), code("denied"));
  assert.equal(frames.length, n);
  assert.doesNotMatch(frames.join(""), /Fixture|test-provider-key/);
});

test("M0 the send boundary rechecks revocation and catches reservation failure", async t => {
  let valid = true;
  const { endpoint, frames } = await mock(t, (hello, ws, ep) => {
    if (frames.length === 1) valid = false;
    ws.send(JSON.stringify(memoryReady(hello, ep)));
  });
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, valid: () => valid }), code("denied"));
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, onSend() { throw Error("PRIVATE reason"); } }), code("quota"));
  assert.equal(frames.length, 2);
  assert.doesNotMatch(frames.join(""), /Fixture|test-provider-key/);
});

test("M0 disabled, invalid and expired requests make no connection", async t => {
  const { endpoint, frames } = await mock(t, () => { throw Error("unexpected connection"); });
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, valid: () => false }), code("denied"));
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, signal: AbortSignal.abort() }), code("cancelled"));
  await assert.rejects(runMemoryModel(endpoint, { ...input, material: "中".repeat(MEMORY_LIMITS.materialBytes / 3 + 1) }, options), code("invalid"));
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, maxOutputTokens: 0 }), code("invalid"));
  await assert.rejects(runMemoryModel({ ...endpoint, model: "" }, input, options), code("invalid"));
  await assert.rejects(runMemoryModel({ ...endpoint, serverUrl: endpoint.serverUrl + "/x" }, input, options), code("invalid"));
  assert.equal(frames.length, 0);
});

test("M0 missing or malformed usage, partial and duplicate frames cannot complete a job", async t => {
  const good = { text: "[]", usage: { input: 1, output: 1 } };
  let trial = 0;
  const { endpoint, frames } = await mock(t, (hello, ws, ep) => {
    ws.send(JSON.stringify(memoryReady(hello, ep)));
    ws.once("message", () => {
      const frame = { type: "memory_result", id: hello.id, result: good };
      const bad = [
        ...[{read:2,write:0},{read:-1,write:0},{read:0.5,write:0},{read:0},{read:0,write:0,extra:true}]
          .map(cache=>({...frame,result:{text:"PRIVATE",usage:{input:1,output:1,cache}}})),
        { ...frame, result: { text: "PRIVATE", usage: { input: 1 } } },
        { ...frame, result: { text: "PRIVATE", usage: { input: 1, output: 8192 } } },
        { ...frame, result: { text: "PRIVATE", usage: { input: 1, output: 2, costUSD: -2 } } },
        { ...frame, id: "wrong" }, { ...frame, type: "text_delta" }, memoryReady(hello, ep),
      ];
      ws.send(JSON.stringify(bad[trial++]));
    });
  });
  for (let i = 0; i < 11; i++) await assert.rejects(runMemoryModel(endpoint, input, options), code("invalid"));
  assert.equal(frames.length, 22);
});

test("M0 negotiated, metered one-shot response accepts only the original request", async t => {
  let calls = 0;
  const result = { text: "[]", usage: { input: 500, output: 5, costUSD: 0.01 } };
  const { endpoint, frames } = await mock(t, (hello, ws, ep) => {
    ws.send(JSON.stringify(memoryReady(hello, ep)));
    ws.once("message", () => ws.send(JSON.stringify({ type: "memory_result", id: hello.id, result })));
  });
  const response = await runMemoryModel({ ...endpoint, apiBaseUrl: endpoint.apiBaseUrl + "/" }, input, {
    ...options, maxCostUSD: 0.1, onSend: () => { calls++; },
  });
  assert.deepEqual(response, result);
  assert.equal(calls, 1);
  const [hello, run] = frames.map(f => JSON.parse(f));
  assert.equal(frames.length, 2);
  assert.deepEqual(run, { type: "memory_run", id: hello.id, apiKey: endpoint.apiKey, ...input });
});

test("M0 response-time revocation, disconnect, abort and deadline preserve fixed error codes", async t => {
  let valid = true, trial = 0;
  const abort = new AbortController();
  const { endpoint } = await mock(t, (hello, ws, ep) => {
    ws.send(JSON.stringify(memoryReady(hello, ep)));
    ws.once("message", () => {
      trial++;
      if (trial === 1) {
        valid = false;
        ws.send(JSON.stringify({ type: "memory_result", id: hello.id, result: { text: "[]", usage: { input: 5, output: 1 } } }));
      } else if (trial === 2) ws.terminate();
      else if (trial === 3) abort.abort();
    });
  });
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, valid: () => valid }), code("denied"));
  await assert.rejects(runMemoryModel(endpoint, input, options), code("offline"));
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, signal: abort.signal }), code("cancelled"));
  await assert.rejects(runMemoryModel(endpoint, input, { ...options, timeoutMs: 50 }), code("timeout"));
});
