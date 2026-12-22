// A separate, single-use WebSocket. No conversation id, transcript or replay.
// The first message contains neither the API key nor any memory content.
import { createHash } from "node:crypto";
import { PROTOCOL_VERSION, USER_MESSAGE_ID } from "./protocol.js";

export const MEMORY_LIMITS = {
  instructionsBytes: 16 * 1024,
  materialBytes: 128 * 1024,
  resultBytes: 64 * 1024,
  outputTokens: 8192,
  timeoutMs: 120_000,
} as const;
// Bound JSON overhead even for heavily escaped strings.
export const MEMORY_FRAME_BYTES = 1024 * 1024;

export interface MemoryModelInput {
  role: "extract" | "consolidate";
  instructions: string;
  material: string;
}
export type MemoryLayout={kind:"rules"|"format"|"limits"|"history"|"batch";bytes:number;hash:string;ttl:0|300|3600}[];
export interface MemoryModelResult {
  text: string;
  /** SDK estimates, including cache creation and reads. Not a billing statement. */
  usage: { layout?:MemoryLayout; input: number; output: number; costUSD?: number; cache?: { read: number; write: number } };
}
export type MemoryRoute = {
  model: string;
  authMode: "claude-login" | "api-key";
  apiBaseUrl: string;
  egress?: "direct" | "relay";
};
export interface MemoryHello {
  type: "memory_hello";
  protocol: number;
  version: 1;
  id: string;
  token: string;
  model: string;
  role: MemoryModelInput["role"];
  maxOutputTokens: number;
  maxCostUSD?: number;
}
export type MemoryReady = Pick<MemoryHello, "id" | "version" | "role" | "model" | "maxOutputTokens" | "maxCostUSD"> & {
  type: "memory_ready";
  route: string;
  mode: "single-turn-no-tools";
  metering: "sdk-usage";
};
export interface MemoryRun extends MemoryModelInput {
  type: "memory_run";
  id: string;
  apiKey: string;
}
export type MemoryReply = {
  type: "memory_result";
  id: string;
  result: MemoryModelResult;
} | { type: "memory_error"; code: MemoryModelCode };

const codes = ["unsupported", "denied", "quota", "busy", "timeout", "cancelled", "offline", "invalid", "failed"] as const;
export type MemoryModelCode = (typeof codes)[number];
export const memoryCode = (value: unknown): value is MemoryModelCode => codes.some(code => value === code);
export class MemoryModelError extends Error {
  constructor(readonly code: MemoryModelCode) {
    super(code);
    this.name = "MemoryModelError";
  }
}

const record = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(key => keys.includes(key));
const text = (v: unknown, bytes: number): v is string => typeof v === "string" && Buffer.byteLength(v) <= bytes &&
  !!v.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\p{Surrogate}/u.test(v);
const count = (v: unknown, limit: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= limit;
const cost = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const validRole = (v: unknown) => v === "extract" || v === "consolidate";

export function validMemoryHello(v: unknown): v is MemoryHello {
  return record(v, ["type", "protocol", "version", "id", "token", "model", "role", "maxOutputTokens", "maxCostUSD"]) &&
    v.type === "memory_hello" && v.version === 1 && v.protocol === PROTOCOL_VERSION &&
    typeof v.id === "string" && USER_MESSAGE_ID.test(v.id) && text(v.token, 8192) &&
    // Require one explicit model. Never pass lists of fallback models or CLI flags.
    typeof v.model === "string" && /^[a-zA-Z0-9][\w./:-]{0,199}$/.test(v.model) &&
    validRole(v.role) && count(v.maxOutputTokens, MEMORY_LIMITS.outputTokens) &&
    (v.maxCostUSD === undefined || cost(v.maxCostUSD) && v.maxCostUSD > 0);
}

export function validMemoryRun(v: unknown, hello: MemoryHello, auth: MemoryRoute["authMode"]): v is MemoryRun {
  return record(v, ["type", "id", "apiKey", "role", "instructions", "material"]) &&
    v.type === "memory_run" && v.id === hello.id && v.role === hello.role &&
    (auth === "claude-login" ? v.apiKey === "" : text(v.apiKey, 8192) && !/\s/.test(v.apiKey)) &&
    text(v.instructions, MEMORY_LIMITS.instructionsBytes) && text(v.material, MEMORY_LIMITS.materialBytes);
}

// "input" retains its original inclusive meaning. Missing details never imply a zero hit rate.
function validCache(value:unknown,total:number) {
  return value===undefined || (record(value,["read","write"]) &&
    typeof value.read==="number" && Number.isSafeInteger(value.read) && value.read>=0 &&
    typeof value.write==="number" && Number.isSafeInteger(value.write) && value.write>=0 &&
    value.read+value.write<=total);
}

export function validMemoryResult(v: unknown, hello: Pick<MemoryHello, "maxOutputTokens" | "maxCostUSD">): v is MemoryModelResult {
  return record(v, ["text", "usage"]) && text(v.text, MEMORY_LIMITS.resultBytes) &&
    record(v.usage, ["input", "output", "costUSD", "cache","layout"]) &&
    (v.usage.layout===undefined||Array.isArray(v.usage.layout)&&v.usage.layout.length<=6&&v.usage.layout.every(b=>
      record(b,["kind","hash","bytes","ttl"])&&typeof b.kind==="string"&&["rules","format","limits","history","batch"].includes(b.kind)&&
      typeof b.hash==="string"&&/^[a-f0-9]{16}$/.test(b.hash)&&count(b.bytes,MEMORY_FRAME_BYTES)&&
      (b.ttl===0||b.ttl===300||b.ttl===3600)))&&
    count(v.usage.input, 10_000_000) && validCache(v.usage.cache,v.usage.input) && count(v.usage.output, hello.maxOutputTokens) &&
    (v.usage.costUSD === undefined ? hello.maxCostUSD === undefined :
      cost(v.usage.costUSD) && (hello.maxCostUSD === undefined || v.usage.costUSD <= hello.maxCostUSD));
}

/** Comparisons use the configured upstream, never a server-side loopback adapter. */
export function memoryReady(hello: MemoryHello, route: MemoryRoute): MemoryReady {
  const url = new URL(route.apiBaseUrl);
  if (url.username || url.password || url.hash || url.search || !["http:", "https:"].includes(url.protocol) ||
      !["api-key", "claude-login"].includes(route.authMode) || !["direct", "relay"].includes(route.egress ?? "direct"))
    throw new MemoryModelError("denied");
  const digest = createHash("sha256").update(JSON.stringify([
    route.authMode, route.egress ?? "direct", url.href.replace(/\/+$/, ""),
  ])).digest("hex");
  return { type: "memory_ready", id: hello.id, version: 1, role: hello.role, model: route.model,
    maxOutputTokens: hello.maxOutputTokens, ...(hello.maxCostUSD !== undefined ? { maxCostUSD: hello.maxCostUSD } : {}),
    route: digest, mode: "single-turn-no-tools", metering: "sdk-usage" };
}
