import { schemaIdentifier } from "./schemaIdentifier";

/** Where the tables live: a schema of their own by name, or `{ prefix }` for
 *  prefixed tables in the connection's own schema. An app whose database role
 *  may not create schemas (a shared database) uses a prefix. */
export type AgentReputationTables = string | { prefix: string };

const identifierOf = (name: string) => {
  if (!schemaIdentifier.test(name) || name.length > 63)
    throw new Error("Invalid PostgreSQL schema");
  return name;
};

/** Longer, and PostgreSQL would cut off the longest names built from it. */
const MAX_PREFIX = 16;
const prefixOf = (prefix: string) => {
  if (prefix.length > MAX_PREFIX)
    throw new Error(`Reputation table prefix is over ${MAX_PREFIX} characters`);
  return identifierOf(prefix);
};

/** `at` goes before a table's name and `own` before an index's: a schema has
 *  its own indexes, but prefixed tables share the app's. */
export const tablesOf = (tables: AgentReputationTables) => {
  if (typeof tables === "string") {
    const schema = identifierOf(tables);
    return {
      at: `"${schema}".`,
      create: `CREATE SCHEMA IF NOT EXISTS "${schema}";`,
      own: "",
      schema,
    };
  }
  const own = `${prefixOf(tables.prefix)}_`;
  return { at: own, create: "", own, schema: undefined };
};
