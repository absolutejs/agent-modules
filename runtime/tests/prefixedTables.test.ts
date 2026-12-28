import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentRuntimeDrizzleSchema,
  agentRuntimePostgresSchemaSql,
  createDrizzleAgentRuntimeStore,
  createPostgresAgentRuntimeStore,
} from "../src";
import { transactionClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.RUNTIME_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_runtime" };

/** Every table and column the Drizzle schema names, as the SQL made them. */
const expectTablesMatch = async (sql: SQL, tables: PgTable[], own: string) => {
  for (const table of tables) {
    const { columns, name, schema } = getTableConfig(table);
    expect(schema).toBeUndefined();
    const made =
      await sql`select column_name from information_schema.columns where table_schema = ${own} and table_name = ${name}`;
    const names = made.map((row: { column_name: string }) => row.column_name);
    for (const column of columns) expect(names).toContain(column.name);
  }
};

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its tables under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql, own) => {
      const schema = agentRuntimePostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const client = transactionClientOf(sql);
      await expectTablesMatch(
        sql,
        Object.values(agentRuntimeDrizzleSchema(namespace)),
        own,
      );
      const stores = [
        createPostgresAgentRuntimeStore({ client, schema: namespace }),
        createDrizzleAgentRuntimeStore(drizzle({ client: sql }), { namespace }),
      ];
      for (const [index, store] of stores.entries()) {
        const now = new Date().toISOString();
        const tenantId = `tenant-${index}`;
        const runId = `run-${index}`;
        await store.createRun({
          actor: { agentId: "agent", tenantId, userId: "user" },
          agent: {
            descriptorDigest: "sha256:test",
            descriptorId: "agent:test",
            descriptorVersion: "1.0.0",
          },
          budget: {},
          createdAt: now,
          goal: "Prefix",
          id: runId,
          input: { portable: true },
          status: "queued",
          updatedAt: now,
          usage: {
            actions: 0,
            costMicros: 0,
            inputTokens: 0,
            outputTokens: 0,
            spendMinor: 0,
            wallTimeMs: 0,
          },
          version: 1,
        });
        expect(await store.listRuns({ tenantId })).toHaveLength(1);
        expect(await store.listSteps(runId)).toEqual([]);
        expect((await store.requestCancel({ now, runId }))?.status).toBe(
          "cancelled",
        );
      }
    }),
  30000,
);
