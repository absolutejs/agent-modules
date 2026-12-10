import { expect, test } from "bun:test";
import type { PgTable } from "drizzle-orm/pg-core";
import { agentRuntimeDrizzleSchema } from "../src";

// Typecheck-level proof: the exported tables are PgTables of the installed
// drizzle-orm (rc.6 added a required `isAlias` table config field, so tables
// whose types were built against an older drizzle-orm stop being assignable).
test("exported drizzle tables are PgTables", () => {
  const schema = agentRuntimeDrizzleSchema();
  const tables: PgTable[] = [schema.runs, schema.steps];
  expect(tables).toHaveLength(2);
});
