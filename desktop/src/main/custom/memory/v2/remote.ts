import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../../../../../../src/protocol";
import {
  MEMORY_FRAME_BYTES, MEMORY_LIMITS, MemoryModelError, memoryCode, memoryReady,
  validMemoryHello, validMemoryResult, validMemoryRun,
  type MemoryHello, type MemoryModelCode, type MemoryModelInput, type MemoryModelResult, type MemoryRoute, type MemoryRun,
} from "../../../../../../src/memory-model";

export { MEMORY_LIMITS, MemoryModelError };
export type { MemoryModelCode, MemoryModelInput, MemoryModelResult };

export interface MemoryModelEndpoint extends MemoryRoute {
  /** Existing SSH bridge (or a test loopback), never a model gateway. */
  serverUrl: string;
  token: string;
  apiKey?: string;
}
export interface MemoryModelOptions {
  signal: AbortSignal;
  valid: () => boolean;
  /** Reserve the call synchronously before the first byte of material could leave. */
  onSend?: () => void;
  timeoutMs?: number;
  maxOutputTokens?: number;
  maxCostUSD?: number;
}

/** The dialog connection is never used to probe for this capability. */
export async function runMemoryModel(endpoint: MemoryModelEndpoint, input: MemoryModelInput,
  options: MemoryModelOptions): Promise<MemoryModelResult> {
  // Multi-source revisions can run past 90 s with adaptive reasoning. Stay
  // within the service deadline and below the 150 s queue lease.
  const { signal, valid, onSend, timeoutMs = input.role==="consolidate"?MEMORY_LIMITS.timeoutMs:90_000 } = options;
  const allowed = () => { try { return !signal.aborted && valid() === true; } catch { return false; } };
  if (signal.aborted) throw new MemoryModelError("cancelled");
  if (!allowed()) throw new MemoryModelError("denied");
  const hello: MemoryHello = {
    type: "memory_hello", protocol: PROTOCOL_VERSION, version: 1, id: randomUUID(), token: endpoint.token,
    model: endpoint.model, role: input.role, maxOutputTokens: options.maxOutputTokens ?? 4096, maxCostUSD: options.maxCostUSD,
  };
  const run: MemoryRun = {
    type: "memory_run", id: hello.id, apiKey: endpoint.authMode === "api-key" ? endpoint.apiKey ?? "" : "",
    role: input.role, instructions: input.instructions, material: input.material,
  };
  if (!/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(endpoint.serverUrl) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MEMORY_LIMITS.timeoutMs ||
      !validMemoryHello(hello) || !validMemoryRun(run, hello, endpoint.authMode))
    throw new MemoryModelError("invalid");
  let expected: ReturnType<typeof memoryReady>;
  try { expected = memoryReady(hello, endpoint); }
  catch { throw new MemoryModelError("denied"); }

  return new Promise((resolve, reject) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(endpoint.serverUrl, {
        // Older peers strictly validate both JSON frames. Opt in on the loopback upgrade only.
        headers: { "X-HeyClaude-Memory-Cache": "1", "X-HeyClaude-Memory-Layout":"1" },
        followRedirects: false, perMessageDeflate: false, maxPayload: MEMORY_FRAME_BYTES,
      });
    } catch { reject(new MemoryModelError("offline")); return; }
    let sent = false, done = false;
    const finish = (result: MemoryModelCode | MemoryModelResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      socket.terminate();
      if (typeof result === "string") reject(new MemoryModelError(result));
      else resolve(result);
    };
    const abort = () => finish("cancelled");
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", () => finish("offline"));
    socket.once("close", () => finish("offline"));
    socket.once("open", () => {
      if (!allowed()) return finish("denied");
      try { socket.send(JSON.stringify(hello)); } catch { finish("offline"); }
    });
    socket.on("message", (raw, binary) => {
      if (done) return;
      if (binary) return finish("invalid");
      if (!allowed()) return finish("denied");
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(raw.toString()); } catch { return finish("invalid"); }
      if (!frame || typeof frame !== "object") return finish("invalid");
      if (frame.type === "memory_error" && memoryCode(frame.code)) return finish(frame.code);
      if (!sent) {
        if (frame.type === "error" && frame.code === "unauthorized") return finish("denied");
        if (frame.type !== "memory_ready") return finish("unsupported");
        if (!isDeepStrictEqual(frame, expected)) return finish("denied");
        try { onSend?.(); } catch { return finish("quota"); }
        if (!allowed()) return finish("denied");
        sent = true;
        try { socket.send(JSON.stringify(run)); } catch { finish("offline"); }
        return;
      }
      if (frame.type !== "memory_result" || frame.id !== hello.id || !validMemoryResult(frame.result, hello))
        return finish("invalid");
      finish(frame.result);
    });
  });
}
