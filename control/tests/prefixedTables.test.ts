import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentControlDrizzleSchema,
  agentControlPostgresSchemaSql,
  createDrizzleOperationStore,
  createPostgresOperationStore,
} from "../src";
import { transactionClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.CONTROL_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_control" };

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
      const schema = agentControlPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const client = transactionClientOf(sql);
      await expectTablesMatch(
        sql,
        Object.values(agentControlDrizzleSchema(namespace)),
        own,
      );
      const stores = [
        createPostgresOperationStore({ client, namespace }),
        createDrizzleOperationStore(drizzle({ client: sql }), { namespace }),
      ];
      for (const [index, store] of stores.entries()) {
        const key = `operation-${index}`;
        const claim = () => store.claim(key, "digest", Date.now(), 1000);
        expect((await claim()).acquired).toBe(true);
        expect(await store.complete(key, "digest", { ok: true })).toBe(true);
        expect(await claim()).toEqual({
          acquired: false,
          response: { ok: true },
        });
      }
    }),
  30000,
);
