import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AgentSandboxAction,
  AgentCapabilityGrant,
  Scope,
  Binding,
  Review,
} from "./types";
import { authorizeAgentSandboxAction } from "./policy";
export const valid = (v: unknown): v is string =>
  typeof v === "string" &&
  !!v.trim() &&
  v.length <= 512 &&
  !/[\x00-\x1f\x7f]/.test(v);
export function limit(v: unknown, fallback: number, ceiling = 4194304) {
  const n = v === undefined ? fallback : v;
  if (
    typeof n !== "number" ||
    !Number.isSafeInteger(n) ||
    n <= 0 ||
    n > ceiling
  )
    throw Error("Invalid resource limit");
  return n;
}
export function digest(value: unknown) {
  const canonical = (v: unknown, depth = 0): unknown => {
    if (depth > 40) throw Error("Invalid payload");
    if (v instanceof Uint8Array)
      return ["binary", Buffer.from(v).toString("base64")];
    if (Array.isArray(v))
      return ["array", ...v.map((x) => canonical(x, depth + 1))];
    if (
      v &&
      typeof v === "object" &&
      Object.getPrototypeOf(v) === Object.prototype
    )
      return [
        "object",
        ...Object.keys(v)
          .sort()
          .map((k) => [
            k,
            canonical((v as Record<string, unknown>)[k], depth + 1),
          ]),
      ];
    if (
      v === null ||
      typeof v === "boolean" ||
      typeof v === "string" ||
      (typeof v === "number" && Number.isFinite(v))
    )
      return v;
    throw Error("Require plain data");
  };
  return (
    "sha256:" +
    createHash("sha256")
      .update(JSON.stringify(canonical(value)))
      .digest("hex")
  );
}
export function sandboxBinding(
  grant: AgentCapabilityGrant,
  action: AgentSandboxAction,
  scope: Scope,
): Binding {
  const { actor, agent, runId } = grant;
  if (
    !isDeepStrictEqual(scope, { actor, agent, runId }) ||
    ![
      actor.tenantId,
      actor.userId,
      actor.agentId,
      agent.descriptorId,
      agent.descriptorVersion,
      agent.descriptorDigest,
      runId,
      grant.id,
      grant.issuer,
      action.requestId,
      action.capabilityId,
    ].every(valid) ||
    (actor.delegationId !== undefined && !valid(actor.delegationId))
  )
    throw Error("Invalid scope");
  if (
    !Array.isArray(grant.capabilities) ||
    grant.capabilities.length > 64 ||
    new Set(grant.capabilities.map((c) => c.id)).size !==
      grant.capabilities.length
  )
    throw Error("Invalid grant");
  for (const c of grant.capabilities) {
    if (!valid(c.id) || !["http", "process", "filesystem"].includes(c.kind))
      throw Error("Invalid capability");
    limit(c.maxUses, 1, 1000000);
  }
  const cap = grant.capabilities.find((c) => c.id === action.capabilityId);
  if (!cap) throw Error("Capability is not granted");
  authorizeAgentSandboxAction(cap, action);
  return {
    grantId: grant.id,
    runId,
    kind: action.kind,
    grantDigest: digest(grant),
    tenant: actor.tenantId,
    account: digest(["sandbox", scope]),
    capabilityId: cap.id,
    requestId: action.requestId,
    requestDigest: digest(action),
    businessKey: digest(["sandbox", grant.id, action.requestId]),
    maxUses: limit(cap.maxUses, 1, 1000000),
  };
}
export function validateReview(b: Binding, r: Review) {
  if (
    r.businessKey !== b.businessKey ||
    ![r.actor, r.reviewId, r.evidence, r.reason].every(valid) ||
    !["confirm", "no-effect"].includes(r.decision)
  )
    throw Error("Invalid review");
  if (r.decision === "confirm") {
    const s = r.result.receipt;
    if (
      !valid(s.authorizationId) ||
      !valid(s.id) ||
      s.grantDigest !== b.grantDigest ||
      s.kind !== b.kind ||
      s.runId !== b.runId ||
      s.grantId !== b.grantId ||
      s.requestId !== b.requestId ||
      s.capabilityId !== b.capabilityId ||
      s.requestDigest !== b.requestDigest ||
      s.outputDigest !== digest(r.result.output)
    )
      throw Error("Wrong receipt");
  }
}
