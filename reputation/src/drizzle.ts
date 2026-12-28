import type { AgentReputationTables } from "./tables";
import { sql } from "drizzle-orm";
import {
  customType,
  primaryKey,
  unique,
  pgTable,
  text,
  type PgAsyncDatabase,
} from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema } from "drizzle-orm/typebox";
import type {
  AgentReputationStore,
  StoredAgentReputationEvidence,
} from "./types";

const portableJsonb = customType<{
  data: StoredAgentReputationEvidence;
  driverData: unknown;
}>({
  dataType: () => "jsonb",
  fromDriver: (value) =>
    (typeof value === "string"
      ? JSON.parse(value)
      : value) as StoredAgentReputationEvidence,
  toDriver: (value) => JSON.stringify(value),
});

import { evidenceStore, type AgentReputationSqlClient } from "./postgres";
export const agentReputationEvidence = pgTable(
  "agent_reputation_evidence_v5",
  {
    document: portableJsonb().notNull(),
    tenantId: text("tenant_id").notNull(),
    evidenceId: text("evidence_id").notNull(),
    subject: text("subject").notNull(),
    scope: text("scope").notNull(),
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    receiptDigest: text("receipt_digest").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.evidenceId] }),
    unique().on(t.tenantId, t.subject, t.source, t.eventId),
    unique().on(t.tenantId, t.subject, t.receiptDigest),
  ],
);
export const agentReputationDrizzleSchema = { agentReputationEvidence };
export const AgentReputationEvidenceInsertSchema = createInsertSchema(
  agentReputationEvidence,
);
export const AgentReputationEvidenceSelectSchema = createSelectSchema(
  agentReputationEvidence,
);

type AnyPgDatabase = PgAsyncDatabase<any, any>;

// Only internal SQL templates become raw fragments. All values stay bound.
function bridge(db: Pick<AnyPgDatabase, "execute">): AgentReputationSqlClient {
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
export const createDrizzleAgentReputationStore = <
  DB extends AnyPgDatabase,
>(options: {
  db: DB;
  /** Where the evidence is, when not `public.agent_reputation_evidence_v5`. */
  schema?: AgentReputationTables;
}): AgentReputationStore => evidenceStore(bridge(options.db), options.schema);
