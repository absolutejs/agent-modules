import { tablesOf, type AgentMemoryTables } from "./tables";
import { sql } from "drizzle-orm";
import {
  customType,
  index,
  integer,
  pgSchema,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  type PgAsyncDatabase,
} from "drizzle-orm/pg-core";
import type {
  AgentMemoryScope,
  AgentMemoryStore,
  StoredAgentMemoryRecord,
} from "./types";

type AnyPgDatabase = PgAsyncDatabase<any, any>;
const portableJsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  fromDriver: (value) =>
    typeof value === "string" ? JSON.parse(value) : value,
  toDriver: (value) => JSON.stringify(value),
});
import {
  createPostgresAgentMemoryStore,
  type AgentMemorySqlTransaction,
} from "./postgres";
import { primaryKey } from "drizzle-orm/pg-core";
export const agentMemoryDrizzleSchema = (
  namespace: AgentMemoryTables = "agent_memory_v3",
) => {
  const { own, schema } = tablesOf(namespace);
  const table = (schema ? pgSchema(schema).table : pgTable) as typeof pgTable;
  const records = table(
    `${own}records`,
    {
      authors: portableJsonb().notNull(),
      agent_id: text().notNull().default(""),
      document: portableJsonb().$type<StoredAgentMemoryRecord>().notNull(),
      expires_at: timestamp({ mode: "date", withTimezone: true }),
      id: text().primaryKey(),
      memory_key: text().notNull(),
      namespace: text().notNull(),
      run_id: text().notNull().default(""),
      tenant_id: text().notNull(),
      updated_at: timestamp({ mode: "date", withTimezone: true }).notNull(),
      user_id: text().notNull().default(""),
      version: integer().notNull(),
    },
    (table) => [
      uniqueIndex(`${own}agent_memory_scope_key_idx`).on(
        table.tenant_id,
        table.namespace,
        table.user_id,
        table.agent_id,
        table.run_id,
        table.memory_key,
      ),
      index(`${own}agent_memory_expiry_idx`)
        .on(table.expires_at)
        .where(sql`${table.expires_at} is not null`),
      index(`${own}agent_memory_subject_idx`).on(
        table.tenant_id,
        table.user_id,
      ),
    ],
  );
  const requests = table(
    `${own}requests`,
    {
      tenant_id: text().notNull(),
      request_id: text().notNull(),
      binding: text(),
      record_id: text(),
      version: integer(),
    },
    (t) => [
      primaryKey({ columns: [t.tenant_id, t.request_id] }),
      index(`${own}memory_request_record_idx`).on(t.record_id),
    ],
  );
  const policies = table(`${own}policies`, {
    tenant_id: text().primaryKey(),
    epoch: text().notNull(),
    destination: text().notNull(),
    generation: integer().notNull().default(0),
  });
  const outbox = table(
    `${own}outbox`,
    {
      tenant_id: text().notNull(),
      id: text().primaryKey(),
      version: integer().notNull(),
      operation: text().notNull(),
      queued_at: timestamp({ mode: "date", withTimezone: true })
        .notNull()
        .default(sql`clock_timestamp()`),
    },
    (t) => [index(`${own}memory_outbox_idx`).on(t.tenant_id, t.queued_at)],
  );
  const identities = table(`${own}identities`, {
    digest: text().primaryKey(),
  });
  const quarantine = table(`${own}quarantine`, {
    digest: text().primaryKey(),
  });
  return { records, requests, policies, outbox, identities, quarantine };
};
// Only internal SQL templates become raw fragments. All values stay bound.
function bridge(db: Pick<AnyPgDatabase, "execute">): AgentMemorySqlTransaction {
  return {
    async query<Row>(query: string, params: readonly unknown[] = []) {
      const stmt = sql.empty();
      for (const part of query.split(/(\$\d+)/)) {
        if (/^\$\d+$/.test(part))
          stmt.append(sql`${params[Number(part.slice(1)) - 1]}`);
        else stmt.append(sql.raw(part));
      }
      const result = (await db.execute(stmt)) as unknown as
        | Row[]
        | { rows: Row[] };
      return { rows: Array.isArray(result) ? result : result.rows };
    },
  };
}
export const createDrizzleAgentMemoryStore = <DB extends AnyPgDatabase>(
  db: DB,
  options: { namespace?: AgentMemoryTables } = {},
): AgentMemoryStore =>
  createPostgresAgentMemoryStore({
    schema: options.namespace,
    client: {
      ...bridge(db),
      transaction: (fn) => db.transaction((tx) => fn(bridge(tx))),
    },
  });
