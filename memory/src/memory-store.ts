import type {
  AgentMemoryStore,
  StoredAgentMemoryRecord,
  MemoryFence,
  AgentMemoryIndexJob,
} from "./types";
import { checkWrite, scopeKey, conflict, sameFence, text } from "./rules";
export const createMemoryAgentMemoryStore = (): AgentMemoryStore => {
  const rows = new Map<string, StoredAgentMemoryRecord>();
  const authors = new Map<string, Set<string>>();
  const requests = new Map<
    string,
    { binding: string | null; record_id: string | null; version: number | null }
  >();
  const fences = new Map<string, MemoryFence>();
  const jobs = new Map<string, AgentMemoryIndexJob>();
  const all = () => [...rows.values()];
  const find = (s: StoredAgentMemoryRecord["scope"], key: string) =>
    all().find((r) => scopeKey(r.scope) === scopeKey(s) && r.key === key);
  const list = (tenant: string) => {
    text(tenant);
    return all()
      .filter((r) => r.scope.tenantId === tenant)
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
      );
  };
  function retire(id: string) {
    for (const [key, v] of requests)
      if (v.record_id === id)
        requests.set(key, { binding: null, record_id: null, version: null });
  }
  function enqueue(f: MemoryFence, r: StoredAgentMemoryRecord, remove = false) {
    if (f.destination)
      jobs.set(r.id, {
        id: r.id,
        tenantId: f.tenantId,
        version: r.version + Number(remove),
        operation: remove ? "remove" : "upsert",
      });
  }
  return {
    durable: false,
    async fence(tenantId, epoch, destination) {
      text(tenantId);
      const f = fences.get(tenantId) ?? {
        tenantId,
        epoch,
        destination,
        generation: 0,
      };
      conflict(f.epoch === epoch && f.destination === destination);
      fences.set(tenantId, f);
      return { ...f };
    },
    async get(scope, key) {
      return structuredClone(find(scope, key));
    },
    async byId(t, id) {
      const r = rows.get(id);
      return r?.scope.tenantId === t ? structuredClone(r) : undefined;
    },
    async list(scope, n) {
      return structuredClone(
        list(scope.tenantId)
          .filter((r) => scopeKey(scope) === scopeKey(r.scope))
          .slice(0, n),
      );
    },
    async listRecords({ tenantId, limit }) {
      return structuredClone(list(tenantId).slice(0, limit));
    },
    async put(input) {
      const { record: r, request, binding, fence: f } = input;
      sameFence(fences.get(f.tenantId)!, f);
      const key = JSON.stringify([f.tenantId, request]);
      const prior = checkWrite(input, find(r.scope, r.key), requests.get(key));
      if (prior) return structuredClone(prior);
      conflict(r.version !== 1 || !authors.has(r.id));
      const copy = structuredClone(r);
      retire(r.id);
      rows.set(r.id, copy);
      authors.set(
        r.id,
        new Set([...(authors.get(r.id) ?? []), ...input.subjects]),
      );
      requests.set(key, { binding, record_id: r.id, version: r.version });
      enqueue(f, r);
      return structuredClone(r);
    },
    async remove(f, w) {
      const current = fences.get(f.tenantId)!;
      sameFence(current, f);
      let matches = list(f.tenantId).filter((r) =>
        w.kind === "key"
          ? r.id === w.id &&
            r.key === w.key &&
            scopeKey(r.scope) === scopeKey(w.scope) &&
            r.version === w.version
          : w.kind === "subject"
            ? r.scope.userId === w.userId || authors.get(r.id)!.has(w.userId)
            : r.expiresAt && Date.parse(r.expiresAt) <= Date.parse(w.now),
      );
      if (w.kind === "expiry") matches = matches.slice(0, w.limit);
      if (w.kind === "key") conflict(matches.length === 1);
      if (w.kind === "subject" || matches.length) current.generation++;
      for (const r of matches) {
        rows.delete(r.id);
        authors.get(r.id)!.clear();
        retire(r.id);
        enqueue(f, r, true);
      }
      return matches.length;
    },
    async pending(t) {
      return [...jobs.values()].filter((j) => j.tenantId === t).length;
    },
    async jobs(t, n) {
      return structuredClone(
        [...jobs.values()].filter((j) => j.tenantId === t).slice(0, n),
      );
    },
    async finish(j, ok) {
      const old = jobs.get(j.id);
      if (old?.version === j.version && old.tenantId === j.tenantId) {
        jobs.delete(j.id);
        if (!ok) jobs.set(j.id, old);
      }
    },
  };
};
