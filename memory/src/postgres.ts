import { identifierOf, tablesOf, type AgentMemoryTables } from "./tables";
import type {
  AgentMemoryScope,
  AgentMemoryStore,
  StoredAgentMemoryRecord,
} from "./types";
export type AgentMemorySqlResult<Row> = { rows: Row[] };
export type AgentMemorySqlTransaction = {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<AgentMemorySqlResult<Row>>;
};
export type AgentMemorySqlClient = AgentMemorySqlTransaction & {
  transaction<Value>(
    work: (tx: AgentMemorySqlTransaction) => Promise<Value>,
  ): Promise<Value>;
};
import { checkWrite, parts, conflict, text, sameFence, hash } from "./rules";
import type { MemoryFence, AgentMemoryIndexJob } from "./types";
export const namespaceOf = (value = "agent_memory_v3") => identifierOf(value);
export const agentMemoryPostgresSchemaSql = (schema?: AgentMemoryTables) => {
  const { at, create, own } = tablesOf(schema ?? "agent_memory_v3");
  return `${create}
 DO $$ BEGIN IF to_regclass('${at}records') IS NOT NULL AND to_regclass('${at}policies') IS NULL THEN RAISE EXCEPTION 'Use a fresh reviewed memory schema'; END IF; END $$;
 CREATE TABLE IF NOT EXISTS ${at}policies(tenant_id text PRIMARY KEY,epoch text NOT NULL,destination text NOT NULL,generation int NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS ${at}records(id text PRIMARY KEY,tenant_id text NOT NULL,namespace text NOT NULL,user_id text NOT NULL DEFAULT '',agent_id text NOT NULL DEFAULT '',run_id text NOT NULL DEFAULT '',memory_key text NOT NULL,version integer NOT NULL,expires_at timestamptz,document jsonb NOT NULL,updated_at timestamptz NOT NULL,authors jsonb NOT NULL, UNIQUE (tenant_id,namespace,user_id,agent_id,run_id,memory_key));
 CREATE INDEX IF NOT EXISTS ${own}agent_memory_expiry_idx ON ${at}records(expires_at) WHERE expires_at IS NOT NULL;
 CREATE INDEX IF NOT EXISTS ${own}agent_memory_subject_idx ON ${at}records(tenant_id,user_id);
 CREATE TABLE IF NOT EXISTS ${at}requests(tenant_id text NOT NULL,request_id text NOT NULL,binding text,record_id text,version int,PRIMARY KEY(tenant_id,request_id));
 CREATE INDEX IF NOT EXISTS ${own}memory_request_record_idx ON ${at}requests(record_id);
 CREATE TABLE IF NOT EXISTS ${at}identities(digest text PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS ${at}outbox(tenant_id text NOT NULL,id text PRIMARY KEY,version int NOT NULL,operation text NOT NULL,queued_at timestamptz NOT NULL DEFAULT clock_timestamp());
 CREATE INDEX IF NOT EXISTS ${own}memory_outbox_idx ON ${at}outbox(tenant_id,queued_at);
 CREATE TABLE IF NOT EXISTS ${at}quarantine(digest text PRIMARY KEY);`;
};
// Legacy IDs were global. Copy only their hashes into a new schema while writers are offline.
export function agentMemoryQuarantineSql(
  legacy = "agent_memory",
  schema?: AgentMemoryTables,
) {
  const src = tablesOf(legacy).at,
    dst = tablesOf(schema ?? "agent_memory_v3").at;
  conflict(src !== dst);
  return `INSERT INTO ${dst}quarantine(digest) SELECT encode(sha256(convert_to(request_id,'UTF8')),'hex') FROM ${src}requests ON CONFLICT DO NOTHING;`;
}
type Row = { document: StoredAgentMemoryRecord | string };
const doc = (r: Row) =>
  typeof r.document === "string"
    ? (JSON.parse(r.document) as StoredAgentMemoryRecord)
    : r.document;
export const createPostgresAgentMemoryStore = ({
  client,
  schema,
}: {
  client: AgentMemorySqlClient;
  schema?: AgentMemoryTables;
}): AgentMemoryStore => {
  const { at } = tablesOf(schema ?? "agent_memory_v3");
  const match =
    "tenant_id=$1 AND namespace=$2 AND user_id=$3 AND agent_id=$4 AND run_id=$5";
  const get = async (
    tx: AgentMemorySqlTransaction,
    s: AgentMemoryScope,
    key: string,
  ) =>
    (
      await tx.query<Row>(
        `SELECT document FROM ${at}records WHERE ${match} AND memory_key=$6`,
        [...parts(s), key],
      )
    ).rows.map(doc)[0];
  async function lock(tx: AgentMemorySqlTransaction, f: MemoryFence) {
    const row = (
      await tx.query<MemoryFence>(
        `SELECT tenant_id AS "tenantId",epoch,destination,generation FROM ${at}policies WHERE tenant_id=$1 FOR UPDATE`,
        [f.tenantId],
      )
    ).rows[0];
    conflict(row);
    sameFence(row, f);
  }
  const queue = `INSERT INTO ${at}outbox(tenant_id,id,version,operation)`;
  const merge = `ON CONFLICT(id) DO UPDATE SET version=excluded.version,operation=excluded.operation,queued_at=clock_timestamp()`;
  return {
    durable: true,
    async fence(tenantId, epoch, destination) {
      text(tenantId);
      await client.query(
        `INSERT INTO ${at}policies(tenant_id,epoch,destination) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [tenantId, epoch, destination],
      );
      const policy = (
        await client.query<MemoryFence>(
          `SELECT generation,epoch,destination FROM ${at}policies WHERE tenant_id=$1`,
          [tenantId],
        )
      ).rows[0];
      conflict(
        policy && policy.epoch === epoch && policy.destination === destination,
      );
      return { ...policy, tenantId };
    },
    get: (scope, key) => get(client, scope, key),
    async byId(t, id) {
      return (
        await client.query<Row>(
          `SELECT document FROM ${at}records WHERE tenant_id=$1 AND id=$2`,
          [t, id],
        )
      ).rows.map(doc)[0];
    },
    async list(s, limit) {
      return (
        await client.query<Row>(
          `SELECT document FROM ${at}records WHERE ${match} ORDER BY updated_at DESC,id LIMIT $6`,
          [...parts(s), limit],
        )
      ).rows.map(doc);
    },
    async listRecords({ tenantId, limit }) {
      text(tenantId);
      return (
        await client.query<Row>(
          `SELECT document FROM ${at}records WHERE tenant_id=$1 ORDER BY updated_at DESC,id LIMIT $2`,
          [tenantId, limit],
        )
      ).rows.map(doc);
    },
    put: (input) =>
      client.transaction(async (tx) => {
        const { record: r, fence: f, request, binding } = input;
        await lock(tx, f);
        const t = f.tenantId;
        conflict(
          !(
            await tx.query(`SELECT 1 FROM ${at}quarantine WHERE digest=$1`, [
              request,
            ])
          ).rows.length,
        );
        const prior = (
          await tx.query<{
            record_id: string;
            version: number;
            binding: string;
          }>(
            `SELECT record_id,version,binding FROM ${at}requests WHERE tenant_id=$1 AND request_id=$2`,
            [t, request],
          )
        ).rows[0];
        const saved = checkWrite(input, await get(tx, r.scope, r.key), prior);
        if (saved) return saved;
        const values = [
          r.id,
          r.version,
          r.expiresAt ?? null,
          JSON.stringify(r),
          r.updatedAt,
          JSON.stringify(
            Object.fromEntries(input.subjects.map((id) => [id, true])),
          ),
        ];
        if (r.version === 1) {
          conflict(
            (
              await tx.query(
                `INSERT INTO ${at}identities(digest) VALUES($1) ON CONFLICT DO NOTHING RETURNING digest`,
                [hash(r.id)],
              )
            ).rows.length,
          );
          await tx.query(
            `INSERT INTO ${at}records(id,version,expires_at,document,updated_at,authors,tenant_id,namespace,user_id,agent_id,run_id,memory_key) VALUES($1,$2,$3::text::timestamptz,$4::text::jsonb,$5::text::timestamptz,$6::text::jsonb,$7,$8,$9,$10,$11,$12)`,
            [...values, ...parts(r.scope), r.key],
          );
        } else {
          conflict(
            (
              await tx.query(
                `UPDATE ${at}records SET version=$2,expires_at=$3::text::timestamptz,document=$4::text::jsonb,updated_at=$5::text::timestamptz,authors=authors || $6::text::jsonb WHERE id=$1 AND tenant_id=$7 AND version=$8 RETURNING id`,
                [...values, t, input.expectedVersion],
              )
            ).rows.length,
          );
          await tx.query(
            `UPDATE ${at}requests SET record_id=NULL,binding=NULL,version=NULL WHERE record_id=$1`,
            [r.id],
          );
        }
        await tx.query(
          `INSERT INTO ${at}requests(tenant_id,request_id,binding,record_id,version) VALUES($1,$2,$3,$4,$5)`,
          [t, request, binding, r.id, r.version],
        );
        if (f.destination)
          await tx.query(`${queue} VALUES($1,$2,$3,'upsert') ${merge}`, [
            t,
            r.id,
            r.version,
          ]);
        return r;
      }),
    remove: (f, w) =>
      client.transaction(async (tx) => {
        await lock(tx, f);
        const t = f.tenantId;
        const [filter, params] =
          w.kind === "key"
            ? [
                match + " AND memory_key=$6 AND id=$7 AND version=$8",
                [...parts(w.scope), w.key, w.id, w.version],
              ]
            : w.kind === "subject"
              ? ["tenant_id=$1 AND (user_id=$2 OR authors ? $2)", [t, w.userId]]
              : [
                  `id IN (SELECT id FROM ${at}records WHERE tenant_id=$1 AND expires_at<=$2::text::timestamptz ORDER BY expires_at,id LIMIT $3)`,
                  [t, w.now, w.limit],
                ];
        if (w.kind === "key") conflict(w.scope.tenantId === t);
        const result = await tx.query<{ total: number }>(
          `WITH gone AS (DELETE FROM ${at}records WHERE ${filter} RETURNING tenant_id,id,version),
 clear AS (UPDATE ${at}requests SET record_id=NULL,binding=NULL,version=NULL WHERE record_id IN (SELECT id FROM gone))
 ${f.destination ? ", cleanup AS (" + queue + " SELECT tenant_id,id,version+1,'remove' FROM gone WHERE true " + merge + ")" : ""}
 SELECT count(*)::int AS total FROM gone`,
          params,
        );
        const total = result.rows[0]!.total;
        if (w.kind === "key") conflict(total === 1);
        if (total || w.kind === "subject")
          await tx.query(
            `UPDATE ${at}policies SET generation=generation+1 WHERE tenant_id=$1`,
            [t],
          );
        return total;
      }),
    async pending(t) {
      return (
        await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM ${at}outbox WHERE tenant_id=$1`,
          [t],
        )
      ).rows[0]!.count;
    },
    async jobs(t, count) {
      return (
        await client.query<AgentMemoryIndexJob>(
          `SELECT tenant_id AS "tenantId",id,version,operation FROM ${at}outbox WHERE tenant_id=$1 ORDER BY queued_at,id LIMIT $2`,
          [t, count],
        )
      ).rows;
    },
    async finish(j, ok) {
      await client.query(
        `${ok ? `DELETE FROM ${at}outbox` : `UPDATE ${at}outbox SET queued_at=clock_timestamp()`} WHERE tenant_id=$1 AND id=$2 AND version=$3`,
        [j.tenantId, j.id, j.version],
      );
    },
  };
};
