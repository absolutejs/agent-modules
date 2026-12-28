import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agentInboxDrizzleSchema,
  agentInboxPostgresSchemaSql,
  createAgentInbox,
  createDrizzleAgentInboxStore,
  createPostgresAgentInboxStore,
} from "../src";
import { config, event, sub } from "./fixture";
import { transactionClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl =
  process.env.INBOX_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const namespace = { prefix: "app_inbox" };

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
      const schema = agentInboxPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const client = transactionClientOf(sql);
      await expectTablesMatch(
        sql,
        Object.values(agentInboxDrizzleSchema(namespace)),
        own,
      );
      const stores = [
        createPostgresAgentInboxStore({ client, schema: namespace }),
        createDrizzleAgentInboxStore(drizzle({ client: sql }), { namespace }),
      ];
      for (const store of stores) {
        const inbox = createAgentInbox(config(store));
        await inbox.subscribe(sub);
        expect(await inbox.ingest(event)).toEqual(await inbox.ingest(event));
        expect(await inbox.listMessages("pending")).toHaveLength(1);
        for (const table of ["subscriptions", "messages", "events"])
          await sql.unsafe(`delete from app_inbox_${table}`);
      }
    }),
  30000,
);
