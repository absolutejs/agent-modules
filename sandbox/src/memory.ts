import type {
  AgentSandboxOperationStore,
  AgentSandboxResult,
  Binding,
} from "./types";
import { validateReview } from "./binding";
export function createMemoryAgentSandboxOperationStore(): AgentSandboxOperationStore {
  const grants = new Map<string, string>(),
    revoked = new Set<string>(),
    uses = new Map<string, number>(),
    requests = new Map<string, string>(),
    authorizations = new Set<string>(),
    reviews = new Map<string, string>();
  const rows = new Map<string, "started" | "unknown" | AgentSandboxResult>();
  return {
    durable: false,
    async begin(b) {
      const g = grants.get(b.grantId);
      if (
        revoked.has(JSON.stringify([b.tenant, b.grantId])) ||
        (g !== undefined && g !== b.grantDigest)
      )
        throw Error("Grant conflict");
      grants.set(b.grantId, b.grantDigest);
      if (requests.has(b.businessKey)) {
        if (requests.get(b.businessKey) !== b.requestDigest)
          throw Error("Request conflict");
        return;
      }
      const key = JSON.stringify([b.grantId, b.capabilityId]),
        used = uses.get(key) ?? 0;
      if (used >= b.maxUses) throw Error("Capability use limit exceeded");
      uses.set(key, used + 1);
      requests.set(b.businessKey, b.requestDigest);
    },
    async active(b) {
      return (
        grants.get(b.grantId) === b.grantDigest &&
        !revoked.has(JSON.stringify([b.tenant, b.grantId]))
      );
    },
    async revoke(g, t) {
      revoked.add(JSON.stringify([t, g]));
    },
    ledger(b: Binding) {
      const key = b.businessKey;
      return {
        durable: true,
        async pending() {
          return rows.get(key) === "unknown"
            ? [{ event: { eventId: key }, reviewId: reviews.get(key)! }]
            : [];
        },
        async execute({ approval }, run) {
          const prior = rows.get(key);
          if (typeof prior === "string") throw Error("Review required");
          if (prior) return structuredClone(prior);
          const token = JSON.stringify([b.account, approval.authorizationId]);
          if (authorizations.has(token)) throw Error("Approval already used");
          authorizations.add(token);
          rows.set(key, "started");
          try {
            const result = await run(key);
            rows.set(key, structuredClone(result));
            return result;
          } catch (e) {
            reviews.set(key, crypto.randomUUID());
            rows.set(key, "unknown");
            throw e;
          }
        },
        async resolve(review) {
          validateReview(b, review);
          if (
            reviews.get(key) !== review.reviewId ||
            rows.get(key) !== "unknown"
          )
            throw Error("Invalid review");
          reviews.delete(key);
          if (review.decision === "confirm")
            rows.set(key, structuredClone(review.result));
          else rows.delete(key);
        },
      };
    },
  };
}
