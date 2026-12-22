import { createHash } from "node:crypto";
import type {
  AgentMemoryScope,
  MemoryWrite,
  StoredAgentMemoryRecord,
  MemoryFence,
} from "./types";
export class MemoryError extends Error {}
export function requireMemory(
  condition: unknown,
  message = "Invalid agent memory input",
): asserts condition {
  if (!condition) throw new MemoryError(message);
}
export function text(value: unknown): asserts value is string {
  requireMemory(
    typeof value === "string" &&
      !!value.trim() &&
      value.length <= 512 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      value.isWellFormed(),
  );
}
export function limit(n: number, max = 200) {
  requireMemory(Number.isSafeInteger(n) && n > 0 && n <= max);
  return n;
}
export const parts = (s: AgentMemoryScope) => [
  s.tenantId,
  s.namespace,
  s.userId ?? "",
  s.agentId ?? "",
  s.runId ?? "",
];
export const scopeKey = (s: AgentMemoryScope) => JSON.stringify(parts(s));
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
// Reject values that JSON storage would silently change.
export function canonical(value: unknown) {
  let count = 0;
  function visit(v: unknown, depth: number): string {
    requireMemory(++count <= 25000 && depth <= 32);
    if (v === null || typeof v === "boolean") return String(v);
    if (typeof v === "number") {
      requireMemory(Number.isFinite(v) && !Object.is(v, -0));
      return String(v);
    }
    if (typeof v === "string") {
      requireMemory(
        v.length <= 2097152 && v.isWellFormed() && !v.includes("\0"),
      );
      return JSON.stringify(v);
    }
    requireMemory(
      typeof v === "object" && Object.getOwnPropertySymbols(v).length === 0,
    );
    if (Array.isArray(v)) {
      requireMemory(v.length <= 25000 && Object.keys(v).length === v.length);
      return "[" + Array.from(v, (x) => visit(x, depth + 1)).join(",") + "]";
    }
    requireMemory(
      Object.getPrototypeOf(v) === Object.prototype ||
        Object.getPrototypeOf(v) === null,
    );
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map(
          (k) =>
            visit(k, depth + 1) +
            ":" +
            visit((v as Record<string, unknown>)[k], depth + 1),
        )
        .join(",") +
      "}"
    );
  }
  const body = visit(value, 0);
  requireMemory(Buffer.byteLength(body) <= 2097152);
  return body;
}
export function conflict(ok: unknown): asserts ok {
  requireMemory(ok, "Agent memory version conflict");
}
export function sameFence(a: MemoryFence, b: MemoryFence) {
  conflict(
    a.tenantId === b.tenantId &&
      a.epoch === b.epoch &&
      a.destination === b.destination &&
      a.generation === b.generation,
  );
}
export function checkWrite(
  input: MemoryWrite,
  current?: StoredAgentMemoryRecord,
  prior?: {
    binding: string | null;
    record_id: string | null;
    version: number | null;
  },
) {
  const { record, expectedVersion, binding, fence } = input;
  conflict(record.scope.tenantId === fence.tenantId);
  if (prior) {
    conflict(
      current &&
        prior.binding === binding &&
        prior.record_id === current.id &&
        prior.version === current.version,
    );
    return current;
  }
  conflict(
    current
      ? current.id === record.id &&
          current.version === expectedVersion &&
          record.version === current.version + 1
      : expectedVersion === undefined && record.version === 1,
  );
}
