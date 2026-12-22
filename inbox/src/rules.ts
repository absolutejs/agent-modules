import { createHash } from "node:crypto";
import type {
  AgentInboxActor,
  AgentInboxTarget,
  StoredInboxMessage,
  AgentInboxMessage,
  AgentSchedule,
  InboxRows,
} from "./types";
export class InboxError extends Error {}
export class AgentInboxVerificationError extends InboxError {
  constructor() {
    super("Agent inbox event verification failed");
  }
}
export class AgentInboxConflict extends InboxError {
  constructor() {
    super("Agent inbox conflict");
  }
}
export function check(value: unknown): asserts value {
  if (!value) throw new InboxError("Invalid inbox input");
}
export function match(value: unknown): asserts value {
  if (!value) throw new AgentInboxConflict();
}
export function text(value: unknown): asserts value is string {
  check(
    typeof value === "string" &&
      !!value.trim() &&
      value.length <= 512 &&
      value.isWellFormed() &&
      !/[\x00-\x1f\x7f]/.test(value),
  );
}
export function bound(n: number, min = 1, max = 200) {
  check(Number.isSafeInteger(n) && n >= min && n <= max);
  return n;
}
export function iso(n: number) {
  return new Date(bound(n, 0, 253402300799999)).toISOString();
}
export function instant(v: string) {
  text(v);
  const n = Date.parse(v);
  check(iso(n) === v || iso(n).replace(".000Z", "Z") === v);
  return n;
}
export function hash(v: string | Uint8Array) {
  return createHash("sha256").update(v).digest("hex");
}
export function digest(v: unknown) {
  let count = 0;
  const body = JSON.stringify(v, (_, value) => {
    check(++count < 50000);
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") {
      check(value.isWellFormed() && !value.includes("\0"));
      return value;
    }
    if (typeof value === "number") {
      check(Number.isFinite(value) && !Object.is(value, -0));
      return value;
    }
    if (Array.isArray(value)) {
      check(value.length === Object.keys(value).length);
      return value;
    }
    check(
      typeof value === "object" &&
        Object.getPrototypeOf(value) === Object.prototype,
    );
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    );
  });
  check(Buffer.byteLength(body) <= 4194304);
  return hash(body);
}
export function fields(o: object, keys: string[]) {
  check(
    Object.getPrototypeOf(o) === Object.prototype &&
      Object.keys(o).every((k) => keys.includes(k)),
  );
}
export function owner(a: AgentInboxActor) {
  text(a.tenantId);
  text(a.userId);
  text(a.agentId);
}
export function target(t: AgentInboxTarget) {
  owner(t);
  fields(t, ["tenantId", "userId", "agentId", "agent", "budget", "goal"]);
  text(t.goal);
  fields(t.agent, ["descriptorId", "descriptorVersion", "descriptorDigest"]);
  text(t.agent.descriptorId);
  text(t.agent.descriptorVersion);
  text(t.agent.descriptorDigest);
  const keys = [
    "actions",
    "costMicros",
    "inputTokens",
    "outputTokens",
    "spendMinor",
    "wallTimeMs",
  ] as const;
  fields(t.budget, [...keys]);
  for (const k of keys)
    bound(
      t.budget[k],
      k === "actions" || k === "wallTimeMs" ? 1 : 0,
      Number.MAX_SAFE_INTEGER,
    );
}
export function summary(r: StoredInboxMessage): AgentInboxMessage {
  const {
    encodedPayload,
    payloadDigest,
    runtimeDigest,
    approvals,
    ...message
  } = r;
  return structuredClone(message);
}
export function publicSchedule(r: InboxRows["schedules"]): AgentSchedule {
  const { encodedPayload, revision, ...schedule } = r;
  return structuredClone(schedule);
}
export function safe<A extends unknown[], T>(work: (...args: A) => Promise<T>) {
  return async (...args: A) => {
    try {
      return await work(...args);
    } catch (e) {
      if (e instanceof InboxError) throw e;
      throw new Error("Agent inbox unavailable");
    }
  };
}
