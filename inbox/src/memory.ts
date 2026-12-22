import type {
  AgentInboxStore,
  AgentInboxTransaction,
  InboxFilter,
  InboxRows,
  InboxTable,
  StoredInboxMessage,
} from "./types";
type Row = InboxRows[InboxTable];
function matches(value: Row, f: InboxFilter) {
  const r = value as StoredInboxMessage &
    Partial<InboxRows["schedules"]> &
    InboxRows["subscriptions"];
  return (
    (!f.actor ||
      (r.target.userId === f.actor.userId &&
        r.target.agentId === f.actor.agentId)) &&
    (!f.source || r.source === f.source) &&
    (!f.stream || r.stream === f.stream) &&
    (!f.kind || r.kinds.includes(f.kind)) &&
    (f.enabled === undefined || f.enabled === r.enabled) &&
    (!f.status || r.status === f.status) &&
    (!f.origin || f.origin === r.origin) &&
    (!f.subscriptionId || r.subscriptionId === f.subscriptionId) &&
    (!f.active ||
      (!r.cancelRequested &&
        ["pending", "leased", "started", "review"].includes(r.status))) &&
    (!f.due || (r.nextAt ?? r.notBefore) <= f.due) &&
    (!f.recover ||
      (["leased", "started"].includes(r.status) &&
        r.leaseExpiresAt! <= f.recover) ||
      (r.expiresAt <= f.recover &&
        ("encodedPayload" in r ||
          ["pending", "leased", "started"].includes(r.status))))
  );
}
export function createMemoryAgentInboxStore(): AgentInboxStore {
  const rows = new Map<string, Row>();
  let tail = Promise.resolve();
  return {
    durable: false,
    async transaction(tenant, work) {
      const prev = tail;
      let unlock!: () => void;
      tail = new Promise<void>((r) => (unlock = r));
      await prev;
      const staged = new Map<string, Row>();
      const key = (k: InboxTable, id: string) =>
        JSON.stringify([tenant, k, id]);
      const tx: AgentInboxTransaction = {
        async get<K extends InboxTable>(k: K, id: string) {
          return structuredClone(
            staged.get(key(k, id)) ?? rows.get(key(k, id)),
          ) as InboxRows[K] | undefined;
        },
        async list<K extends InboxTable>(k: K, f: InboxFilter, n: number) {
          const out: InboxRows[K][] = [];
          for (const [token, row] of new Map([...rows, ...staged])) {
            const [t, table] = JSON.parse(token);
            if (t === tenant && table === k && matches(row, f))
              out.push(structuredClone(row) as InboxRows[K]);
          }
          const order = (r: Row) =>
            "nextAt" in r ? r.nextAt : "notBefore" in r ? r.notBefore : "";
          return out
            .sort(
              (a, b) =>
                order(a).localeCompare(order(b)) || (a.id < b.id ? 1 : -1),
            )
            .slice(0, n);
        },
        async save(k, id, r) {
          staged.set(key(k, id), structuredClone(r));
        },
      };
      try {
        const value = await work(tx);
        for (const [k, r] of staged) rows.set(k, r);
        return value;
      } finally {
        unlock();
      }
    },
  };
}
