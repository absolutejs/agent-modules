import { tablesOf, type AgentInboxTables } from "./tables";
import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  jsonb,
  pgSchema,
  pgTable,
  primaryKey,
  text,
  type PgAsyncDatabase,
} from "drizzle-orm/pg-core";
import type { AgentInboxStore, InboxRows, InboxTable } from "./types";
import {
  createPostgresAgentInboxStore,
  type AgentInboxSqlTransaction,
} from "./postgres";
type AnyPgDatabase = PgAsyncDatabase<any, any>;
export function agentInboxDrizzleSchema(namespace?: AgentInboxTables) {
  const { own, schema } = tablesOf(namespace ?? "agent_inbox_v5");
  const tableOf = (schema ? pgSchema(schema).table : pgTable) as typeof pgTable;
  const locks = tableOf(`${own}locks`, {
    tenant_id: text().primaryKey(),
    generation: bigint({ mode: "bigint" }).notNull().default(0n),
  });
  function table<K extends InboxTable>(k: K) {
    return tableOf(
      `${own}${k}`,
      {
        tenant_id: text().notNull(),
        id: text().notNull(),
        document: jsonb().$type<InboxRows[K]>().notNull(),
      },
      (t) => [
        primaryKey({ columns: [t.tenant_id, t.id] }),
        ...(k === "messages"
          ? [
              index(`${own}inbox_message_due`).on(
                t.tenant_id,
                sql`(${t.document}->>'status')`,
                sql`(${t.document}->>'notBefore')`,
              ),
              index(`${own}inbox_message_origin`).on(
                t.tenant_id,
                sql`(${t.document}->>'origin')`,
                sql`(${t.document}->>'subscriptionId')`,
              ),
            ]
          : []),
        ...(k === "schedules"
          ? [
              index(`${own}inbox_schedule_due`).on(
                t.tenant_id,
                sql`(${t.document}->>'nextAt')`,
              ),
            ]
          : []),
        ...(k === "subscriptions"
          ? [
              index(`${own}inbox_stream`).on(
                t.tenant_id,
                sql`(${t.document}->>'source')`,
                sql`(${t.document}->>'stream')`,
              ),
            ]
          : []),
      ],
    );
  }
  return {
    locks,
    subscriptions: table("subscriptions"),
    messages: table("messages"),
    schedules: table("schedules"),
    events: table("events"),
    reviews: table("reviews"),
    quarantine: table("quarantine"),
  };
}
// Only internal SQL templates become raw fragments. All values stay bound.
function bridge(db: Pick<AnyPgDatabase, "execute">): AgentInboxSqlTransaction {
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
export const createDrizzleAgentInboxStore = <DB extends AnyPgDatabase>(
  db: DB,
  options: { namespace?: AgentInboxTables } = {},
): AgentInboxStore =>
  createPostgresAgentInboxStore({
    schema: options.namespace,
    client: {
      ...bridge(db),
      transaction: (fn) => db.transaction((tx) => fn(bridge(tx))),
    },
  });
