import { schemaIdentifier } from "./schemaIdentifier";
import type {
  AgentReputationStore,
  StoredAgentReputationEvidence,
} from "./types";

export type AgentReputationSqlClient = {
  query: <Row = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ) => Promise<{ rows: Row[] }>;
};

const identifier = (value: string) => {
  if (!schemaIdentifier.test(value) || value.length > 63)
    throw new Error("Invalid PostgreSQL schema");
  return `"${value}"`;
};

const table = (schema?: string) =>
  schema === undefined
    ? '"public".agent_reputation_evidence_v5'
    : identifier(schema) + ".evidence_v5";
export function agentReputationPostgresSchemaSql(schema = "agent_reputation") {
  return (
    "CREATE SCHEMA IF NOT EXISTS " + identifier(schema) + ";" + tableSql(schema)
  );
}
function tableSql(schema?: string) {
  return (
    "CREATE TABLE IF NOT EXISTS " +
    table(schema) +
    " (tenant_id text not null,evidence_id text not null,subject text not null,scope text not null,source text not null,event_id text not null,receipt_digest text not null,document jsonb not null,primary key(tenant_id,evidence_id),unique(tenant_id,subject,source,event_id),unique(tenant_id,subject,receipt_digest));"
  );
}
export const agentReputationDrizzleSchemaSql = () => tableSql();
export function createPostgresAgentReputationStore(options: {
  client: AgentReputationSqlClient;
  schema?: string;
}) {
  return evidenceStore(options.client, options.schema ?? "agent_reputation");
}
export function evidenceStore(
  client: AgentReputationSqlClient,
  schema?: string,
): AgentReputationStore {
  const t = table(schema);
  const read = async (where: string, args: unknown[]) =>
    (
      await client.query<{ document: StoredAgentReputationEvidence | string }>(
        "SELECT document FROM " + t + " WHERE " + where + " LIMIT 10001",
        args,
      )
    ).rows.map(({ document: d }) =>
      typeof d === "string" ? JSON.parse(d) : d,
    );
  return {
    async get(tenant, id) {
      return (await read("tenant_id=$1 AND evidence_id=$2", [tenant, id]))[0];
    },
    list(a) {
      return read(
        "tenant_id=$1 AND subject=$2 AND scope=$3 AND document->'claim'->>'version'=$4 AND document->'claim'->>'descriptorDigest'=$5",
        [a.tenantId, a.subject, a.scope, a.version, a.descriptorDigest],
      );
    },
    async put(row) {
      const c = row.claim;
      return (
        (
          await client.query(
            "INSERT INTO " +
              t +
              " (tenant_id,evidence_id,subject,scope,source,event_id,receipt_digest,document) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text::jsonb) ON CONFLICT DO NOTHING RETURNING evidence_id",
            [
              c.tenantId,
              c.evidenceId,
              c.subject,
              c.scope,
              c.source,
              c.eventId,
              c.receiptDigest,
              JSON.stringify(row),
            ],
          )
        ).rows.length === 1
      );
    },
    async update(row, revision) {
      const c = row.claim;
      return (
        (
          await client.query(
            "UPDATE " +
              t +
              " SET document=$1::text::jsonb WHERE tenant_id=$2 AND evidence_id=$3 AND jsonb_array_length(document->'history')=$4 AND document->'claim'=$5::text::jsonb RETURNING evidence_id",
            [
              JSON.stringify(row),
              c.tenantId,
              c.evidenceId,
              revision,
              JSON.stringify(c),
            ],
          )
        ).rows.length === 1
      );
    },
  };
}
