import { identifierOf, tablesOf, type AgentInboxTables } from "./tables";
export type AgentInboxSqlResult<Row> = { rows: Row[] };
export type AgentInboxSqlTransaction = {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<AgentInboxSqlResult<Row>>;
};
export type AgentInboxSqlClient = AgentInboxSqlTransaction & {
  transaction<Value>(
    work: (tx: AgentInboxSqlTransaction) => Promise<Value>,
  ): Promise<Value>;
};
import type {
  AgentInboxStore,
  InboxFilter,
  InboxRows,
  InboxTable,
} from "./types";
const tables = [
  "subscriptions",
  "schedules",
  "messages",
  "events",
  "reviews",
  "quarantine",
];
export const namespaceOf = (value = "agent_inbox_v5") => identifierOf(value);
export function agentInboxPostgresSchemaSql(schema?: AgentInboxTables) {
  const { at, create, own } = tablesOf(schema ?? "agent_inbox_v5");
  return `${create}
 DO $$ BEGIN IF to_regclass('${at}messages') IS NOT NULL AND to_regclass('${at}events') IS NULL THEN RAISE EXCEPTION 'Use a fresh Inbox schema'; END IF; END $$;
 CREATE TABLE IF NOT EXISTS ${at}locks(tenant_id text PRIMARY KEY, generation bigint NOT NULL DEFAULT 0);
 ${tables.map((k) => `CREATE TABLE IF NOT EXISTS ${at}${k}(tenant_id text NOT NULL,id text NOT NULL,document jsonb NOT NULL,PRIMARY KEY(tenant_id,id));`).join("\n")}
 CREATE INDEX IF NOT EXISTS ${own}inbox_message_due ON ${at}messages(tenant_id,(document->>'status'),(document->>'notBefore'));
 CREATE INDEX IF NOT EXISTS ${own}inbox_message_origin ON ${at}messages(tenant_id,(document->>'origin'),(document->>'subscriptionId'));
 CREATE INDEX IF NOT EXISTS ${own}inbox_schedule_due ON ${at}schedules(tenant_id,(document->>'nextAt'));
 CREATE INDEX IF NOT EXISTS ${own}inbox_stream ON ${at}subscriptions(tenant_id,(document->>'source'),(document->>'stream'));`;
}
// Old events lacked a verified stream. Block all streams for that tenant/source/ID.
export function agentInboxQuarantineSql(
  legacy = "agent_inbox",
  schema?: AgentInboxTables,
) {
  const src = tablesOf(legacy),
    dst = tablesOf(schema ?? "agent_inbox_v5");
  if (src.at === dst.at) throw Error("Separate schemas required");
  return `WITH copied AS (INSERT INTO ${dst.at}quarantine(tenant_id,id,document)
 SELECT tenant,id,jsonb_build_object('id',id) FROM
 (SELECT NULLIF(document->'target'->>'tenantId','') AS tenant,
 encode(sha256(convert_to(source,'UTF8')),'hex')||encode(sha256(convert_to(source_event_id,'UTF8')),'hex') AS id
 FROM ${src.at}messages) legacy ON CONFLICT DO NOTHING RETURNING id)
 INSERT INTO ${dst.at}quarantine(tenant_id,id,document) VALUES ('','${src.schema}','{"reviewed":true}') ON CONFLICT DO NOTHING;`;
}
export function createPostgresAgentInboxStore({
  client,
  schema,
}: {
  client: AgentInboxSqlClient;
  schema?: AgentInboxTables;
}): AgentInboxStore {
  const { at } = tablesOf(schema ?? "agent_inbox_v5");
  function table(k: InboxTable) {
    if (!tables.includes(k)) throw Error("Invalid table");
    return at + k;
  }
  return {
    durable: true,
    transaction: (tenant, work) =>
      client.transaction(async (tx) => {
        if (at === "agent_inbox_v5.") {
          const pending = await tx.query(
            `SELECT 1 WHERE to_regclass('agent_inbox.messages') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${at}quarantine WHERE tenant_id='' AND id='agent_inbox')`,
          );
          if (pending.rows.length)
            throw Error("Inbox requires offline quarantine");
        }
        // Serialize only the short state transitions. No codec, policy or handler calls under this lock.
        await tx.query(
          `INSERT INTO ${at}locks AS l (tenant_id) VALUES ($1) ON CONFLICT(tenant_id) DO UPDATE SET generation=l.generation+1`,
          [tenant],
        );
        async function select<K extends InboxTable>(
          k: K,
          f: InboxFilter,
          n: number,
          id?: string,
        ): Promise<InboxRows[K][]> {
          const args: unknown[] = [tenant];
          const bind = (v: unknown) => {
            args.push(v);
            return "$" + args.length;
          };
          const filters = ["tenant_id=$1"];
          if (id !== undefined) filters.push("id=" + bind(id));
          if (f.actor)
            for (const key of ["userId", "agentId"] as const)
              filters.push(
                `document->'target'->>'${key}'=` + bind(f.actor[key]),
              );
          for (const key of [
            "source",
            "stream",
            "origin",
            "subscriptionId",
            "status",
            "enabled",
          ] as const)
            if (f[key] !== undefined)
              filters.push(`document->>'${key}'=` + bind(String(f[key])));
          if (f.kind) filters.push("document->'kinds' ? " + bind(f.kind));
          if (f.active)
            filters.push(
              "NOT (document ? 'cancelRequested') AND document->>'status' IN ('pending','leased','started','review')",
            );
          const order =
            k === "schedules"
              ? "document->>'nextAt'"
              : k === "messages"
                ? "document->>'notBefore'"
                : "id";
          if (f.due) filters.push(order + "<=" + bind(f.due));
          if (f.recover)
            filters.push(
              `((document->>'status' IN ('leased','started') AND document->>'leaseExpiresAt'<=${bind(f.recover)}) OR (document->>'expiresAt'<=${bind(f.recover)} AND (document ? 'encodedPayload' OR document->>'status' IN ('pending','leased','started'))))`,
            );
          const rows = await tx.query<{ document: InboxRows[K] | string }>(
            `SELECT document FROM ${table(k)} WHERE ${filters.join(" AND ")} ORDER BY ${order},id DESC LIMIT ${bind(n)}`,
            args,
          );
          return rows.rows.map((r) =>
            typeof r.document === "string"
              ? JSON.parse(r.document)
              : r.document,
          );
        }
        return work({
          get: async (k, id) => (await select(k, {}, 1, id))[0],
          list: select,
          async save(k, id, row) {
            await tx.query(
              `INSERT INTO ${table(k)} (tenant_id,id,document) VALUES ($1,$2,$3::text::jsonb) ON CONFLICT(tenant_id,id) DO UPDATE SET document=excluded.document`,
              [tenant, id, JSON.stringify(row)],
            );
          },
        });
      }),
  };
}
