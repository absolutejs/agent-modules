import type {
  AgentReputationStore,
  StoredAgentReputationEvidence,
} from "./types";
const copy = structuredClone;
export function createMemoryAgentReputationStore(): AgentReputationStore {
  const rows = new Map<string, StoredAgentReputationEvidence>();
  const key = (tenant: string, id: string) => JSON.stringify([tenant, id]);
  return {
    async get(t, id) {
      return copy(rows.get(key(t, id)));
    },
    async list(target) {
      return copy(
        [...rows.values()]
          .filter(
            ({ claim: c }) =>
              c.tenantId === target.tenantId &&
              c.subject === target.subject &&
              c.scope === target.scope &&
              c.descriptorDigest === target.descriptorDigest &&
              c.version === target.version,
          )
          .slice(0, 10001),
      );
    },
    async put(row) {
      const c = row.claim,
        k = key(c.tenantId, c.evidenceId);
      if (rows.has(k)) return false;
      for (const { claim: r } of rows.values())
        if (
          r.tenantId === c.tenantId &&
          r.subject === c.subject &&
          (r.receiptDigest === c.receiptDigest ||
            (r.source === c.source && r.eventId === c.eventId))
        )
          return false;
      rows.set(k, copy(row));
      return true;
    },
    async update(row, revision) {
      const k = key(row.claim.tenantId, row.claim.evidenceId),
        old = rows.get(k);
      if (!old || old.history.length !== revision) return false;
      rows.set(k, copy({ ...row, claim: old.claim }));
      return true;
    },
  };
}
