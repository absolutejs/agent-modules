import { tablesOf, type AgentDiscoveryTables } from "./tables";
import type {
  AgentRecord,
  AgentRegistryStore,
  AgentSearchQuery,
} from "./types";

export type DiscoverySqlResult<Row> = { rows: Row[] };
export type DiscoverySqlClient = {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<DiscoverySqlResult<Row>>;
};

import type { RegistryEntry, RegistryReview } from "./types";
import { sha256 } from "./canonical";
import { validText, validDate } from "./validation";
export function agentDiscoveryPostgresSchemaSql(
  schema: AgentDiscoveryTables = "agent_discovery",
) {
  const { at, create } = tablesOf(schema);
  return `${create}
 CREATE TABLE IF NOT EXISTS ${at}heads(id text COLLATE "C" PRIMARY KEY, revision bigint NOT NULL, document jsonb NOT NULL);
 CREATE TABLE IF NOT EXISTS ${at}history(id text PRIMARY KEY, review jsonb NOT NULL);
 CREATE TABLE IF NOT EXISTS ${at}cutover(singleton boolean PRIMARY KEY CHECK(singleton),review jsonb NOT NULL);`;
}
type DB = DiscoverySqlClient & {
  transaction<T>(fn: (tx: DiscoverySqlClient) => Promise<T>): Promise<T>;
};
const parse = (v: RegistryEntry | string): RegistryEntry =>
  typeof v === "string" ? JSON.parse(v) : v;
export async function migrateAgentDiscovery({
  client,
  schema = "agent_discovery",
  review,
}: {
  client: DB;
  schema?: AgentDiscoveryTables;
  review: RegistryReview;
}) {
  const { at } = tablesOf(schema),
    decision = structuredClone(review);
  if (![decision.operator, decision.reason, decision.evidence].every(validText))
    throw Error("Missing offline review");
  return client.transaction(async (tx) => {
    await tx.query(
      `LOCK TABLE ${at}heads, ${at}agents IN ACCESS EXCLUSIVE MODE`,
    );
    if (
      (await tx.query(`SELECT 1 FROM ${at}heads LIMIT 1`)).rows.length ||
      (await tx.query(`SELECT 1 FROM ${at}cutover`)).rows.length
    )
      throw Error("Registry is not empty");
    let after: string | undefined,
      count = 0;
    while (true) {
      const batch = await tx.query<{
        id: string;
        document: AgentRecord | string;
        last_update: string;
      }>(
        `SELECT id,document,(extract(epoch from updated_at)*1000)::text AS last_update FROM ${at}agents WHERE $1::text IS NULL OR id>$1 ORDER BY id LIMIT 32`,
        [after ?? null],
      );
      if (!batch.rows.length) break;
      for (const r of batch.rows) {
        const record: AgentRecord =
          typeof r.document === "string" ? JSON.parse(r.document) : r.document;
        const d = record.signed.document;
        if (
          !validText(r.id) ||
          r.id !== d.id ||
          !validDate(d.updatedAt) ||
          Number(r.last_update) !== Date.parse(d.updatedAt) ||
          !validText(d.publisher.id) ||
          !validDate(record.firstSeenAt)
        )
          throw Error("Review invalid legacy record");
        const fence: RegistryEntry = {
          id: r.id,
          revision: 1,
          state: "legacy",
          updatedAt: d.updatedAt,
          publisherId: d.publisher.id,
          digest: await sha256(d),
          review: decision,
          firstSeenAt: record.firstSeenAt,
          lastSeenAt: record.lastSeenAt,
        };
        await tx.query(`INSERT INTO ${at}heads VALUES ($1,1,$2::text::jsonb)`, [
          r.id,
          JSON.stringify(fence),
        ]);
        after = r.id;
        count++;
      }
    }
    await tx.query(`INSERT INTO ${at}cutover VALUES (true,$1::text::jsonb)`, [
      JSON.stringify({ ...decision, count }),
    ]);
    return count;
  });
}
export const createPostgresAgentRegistry = ({
  client,
  schema = "agent_discovery",
}: {
  client: DiscoverySqlClient;
  schema?: AgentDiscoveryTables;
}): AgentRegistryStore => {
  const { at } = tablesOf(schema);
  async function ready() {
    if (
      (
        await client.query(
          `SELECT 1 WHERE to_regclass('${at}agents') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ${at}cutover)`,
        )
      ).rows.length
    )
      throw Error("Offline registry review required");
  }
  type Row = { document: RegistryEntry | string };
  return {
    async get(id) {
      await ready();
      const r = (
        await client.query<Row>(`SELECT document FROM ${at}heads WHERE id=$1`, [
          id,
        ])
      ).rows[0];
      return r ? parse(r.document) : undefined;
    },
    async list(after, limit) {
      await ready();
      return (
        await client.query<Row>(
          `SELECT document FROM ${at}heads WHERE id>$1 ORDER BY id LIMIT $2`,
          [after, limit],
        )
      ).rows.map((r) => parse(r.document));
    },
    async commit(row, expected) {
      if (row.revision !== expected + 1) return false;
      await ready();
      const change =
        expected === 0
          ? `INSERT INTO ${at}heads (id,revision,document) VALUES ($1,1,$2::text::jsonb) ON CONFLICT DO NOTHING`
          : `UPDATE ${at}heads SET revision=revision+1,document=$2::text::jsonb WHERE id=$1 AND revision=$3`;
      const result = await client.query(
        `WITH changed AS (${change} RETURNING id,revision,document)
 INSERT INTO ${at}history SELECT jsonb_build_array(id,revision)::text,document-'signed' FROM changed RETURNING id`,
        [row.id, JSON.stringify(row), ...(expected ? [expected] : [])],
      );
      return result.rows.length === 1;
    },
  };
};
