/** Where the tables live: a schema of their own by name, or `{ prefix }` for
 *  prefixed tables in the connection's own schema. An app whose database role
 *  may not create schemas (a shared database) uses a prefix. */
export type AgentDiscoveryTables = string | { prefix: string };

const identifierOf = (name: string) => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name))
    throw new Error("Invalid SQL namespace");
  return name;
};

/** Longer, and PostgreSQL would cut off the longest names built from it. */
const MAX_PREFIX = 16;
const prefixOf = (prefix: string) => {
  if (prefix.length > MAX_PREFIX)
    throw new Error(`Discovery table prefix is over ${MAX_PREFIX} characters`);
  return identifierOf(prefix);
};

/** `at` goes before a table's name and `own` before an index's: a schema has
 *  its own indexes, but prefixed tables share the app's. */
export const tablesOf = (tables: AgentDiscoveryTables) => {
  if (typeof tables === "string") {
    const schema = identifierOf(tables);
    return {
      at: `${schema}.`,
      create: `CREATE SCHEMA IF NOT EXISTS ${schema};`,
      own: "",
      schema,
    };
  }
  const own = `${prefixOf(tables.prefix)}_`;
  return { at: own, create: "", own, schema: undefined };
};
