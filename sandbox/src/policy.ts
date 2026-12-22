import type { AgentCapability, AgentSandboxAction } from "./types";
import { valid, limit } from "./binding";
const deny = (): never => {
  throw Error("Action not granted");
};
export const safePath = (s: string) =>
  typeof s === "string" &&
  s.startsWith("/") &&
  !/[\\%?#\x00-\x1f\x7f]/.test(s) &&
  Buffer.byteLength(s) <= 4096 &&
  (s === "/" ||
    s
      .slice(1)
      .split("/")
      .every((x) => x && x !== "." && x !== ".."));
const within = (base: string, path: string) =>
  safePath(base) &&
  safePath(path) &&
  (base === "/" || base === path || path.startsWith(base + "/"));
const bytes = (v: unknown) =>
  v === undefined
    ? 0
    : typeof v === "string"
      ? Buffer.byteLength(v)
      : v instanceof Uint8Array
        ? v.byteLength
        : deny();
const map = (x: unknown) =>
  x === undefined ||
  (!!x &&
    typeof x === "object" &&
    Object.getPrototypeOf(x) === Object.prototype);
const list = (x: unknown): x is string[] =>
  Array.isArray(x) && x.length > 0 && x.every(valid);
export function authorizeAgentSandboxAction(
  c: AgentCapability,
  a: AgentSandboxAction,
): void {
  if (c.id !== a.capabilityId || !valid(a.requestId)) deny();
  const fields = (keys: string[]) => {
    if (
      Object.keys(a).some(
        (k) => !["kind", "capabilityId", "requestId", ...keys].includes(k),
      )
    )
      deny();
  };
  if (a.kind === "http" && c.kind === "http") {
    fields(["url", "method", "headers", "credentials", "body"]);
    if (
      typeof a.url !== "string" ||
      a.url.length > 8192 ||
      /[\\#\s]/.test(a.url)
    )
      deny();
    const u = new URL(a.url);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      !list(c.origins) ||
      !c.origins.includes(u.origin) ||
      !a.url.startsWith(u.origin + "/") ||
      a.url.split("?")[0] !== u.origin + u.pathname ||
      !list(c.methods) ||
      !c.methods.includes(a.method) ||
      !["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"].includes(a.method) ||
      !list(c.pathPrefixes) ||
      !c.pathPrefixes.some((p) => within(p, u.pathname))
    )
      deny();
    if (
      !map(a.headers) ||
      !map(c.credentialBindings) ||
      !map(a.credentials) ||
      bytes(a.body) > limit(c.maxRequestBytes, 1048576) ||
      (a.body !== undefined && ["GET", "HEAD"].includes(a.method))
    )
      deny();
    limit(c.maxResponseBytes, 1048576);
    const names = new Set<string>();
    for (const [k, v] of Object.entries(a.headers ?? {})) {
      if (
        !["accept", "content-type", "if-match", "if-none-match"].includes(k) ||
        !valid(v)
      )
        deny();
      names.add(k);
    }
    for (const [k, v] of Object.entries(a.credentials ?? {})) {
      const allowed = c.credentialBindings?.[k];
      if (
        !["authorization", "x-api-key"].includes(k) ||
        names.has(k) ||
        !list(allowed) ||
        !allowed.includes(v)
      )
        deny();
    }
    return;
  }
  if (a.kind === "filesystem" && c.kind === "filesystem") {
    fields(["operation", "path", "data"]);
    limit(c.maxReadBytes, 1048576);
    limit(c.maxWriteBytes, 1048576);
    if (
      !["read", "write"].includes(a.operation) ||
      a.path === "/" ||
      !Array.isArray(c.roots) ||
      !c.roots.some(
        (r) =>
          within(r.path, a.path) &&
          (r.access === "read-write" || r.access === a.operation),
      )
    )
      deny();
    if (
      a.operation === "read"
        ? a.data !== undefined
        : a.data === undefined ||
          bytes(a.data) > limit(c.maxWriteBytes, 1048576)
    )
      deny();
    return;
  }
  if (a.kind === "process" && c.kind === "process") {
    fields(["executable", "args", "cwd"]);
    limit(c.timeoutMs, 5000, 60000);
    limit(c.maxOutputBytes, 65536, 1048576);
    if (
      "credentialBindings" in c ||
      "argumentPrefixes" in c ||
      !list(c.executables) ||
      !safePath(a.executable) ||
      !c.executables.includes(a.executable) ||
      !list(c.workingDirectories) ||
      !a.cwd ||
      !safePath(a.cwd) ||
      !c.workingDirectories.includes(a.cwd) ||
      !Array.isArray(a.args) ||
      a.args.length > 64 ||
      a.args.some((x) => !valid(x)) ||
      !Array.isArray(c.arguments) ||
      !c.arguments.some(
        (row) =>
          Array.isArray(row) &&
          row.length === a.args.length &&
          row.every((x, i) => x === a.args[i]),
      )
    )
      deny();
    return;
  }
  deny();
}
