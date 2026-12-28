import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentMemoryDrizzleSchema,
  agentMemoryPostgresSchemaSql,
  createAgentMemory,
  createDrizzleAgentMemoryStore,
  createPostgresAgentMemoryStore,
} from "../src";
import { transactionClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.MEMORY_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_memory" };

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
      const schema = agentMemoryPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const client = transactionClientOf(sql);
      await expectTablesMatch(
        sql,
        Object.values(agentMemoryDrizzleSchema(namespace)),
        own,
      );
      const stores = [
        createPostgresAgentMemoryStore({ client, schema: namespace }),
        createDrizzleAgentMemoryStore(drizzle({ client: sql }), { namespace }),
      ];
      for (const [index, store] of stores.entries()) {
        const memory = createAgentMemory({
          authorize: () => true,
          authorizeAdmin: () => true,
          authorizeShared: () => true,
          codec: {
            decode: async (value) =>
              JSON.parse((value as { fixture: string }).fixture),
            encode: async (value) => ({ fixture: JSON.stringify(value) }),
          },
          epoch: "prefixed",
          index: {
            apply: async () => {},
            destination: "synthetic",
            project: (record) => ({ preview: record.key }),
            search: async () => [],
            versioned: true,
          },
          maxTtlMs: 60_000,
          mode: "live",
          store,
          validateWrite: () => true,
          verifyActor: () => true,
          verifyMigration: () => true,
        });
        const tenantId = `tenant-${index}`;
        const actor = { agentId: "agent", tenantId, userId: "user" };
        const scope = { namespace: "project", tenantId };
        const now = Date.now();
        await memory.put({
          actor,
          expiresAt: new Date(now + 30_000).toISOString(),
          key: "theme",
          provenance: {
            digest: "fixture",
            retrievedAt: new Date(now).toISOString(),
            source: "test",
            sourceType: "user",
          },
          requestId: "prefixed:write",
          scope,
          value: { color: "blue" },
        });
        expect((await memory.get(actor, scope, "theme"))?.value).toEqual({
          color: "blue",
        });
        expect(await memory.list(actor)).toHaveLength(1);
        expect((await memory.sync(actor)).pending).toBe(0);
        expect((await memory.eraseSubject(actor, "user")).removed).toBe(1);
        expect((await memory.sync(actor)).pending).toBe(0);
        expect(await memory.list(actor)).toEqual([]);
      }
    }),
  30000,
);
