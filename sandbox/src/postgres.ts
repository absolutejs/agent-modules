import {
  createPostgresToolLedger,
  TOOL_LEDGER_SCHEMA_SQL,
} from "@absolutejs/reliability";
import type { AgentSandboxOperationStore, AgentSandboxResult } from "./types";
import { valid, validateReview } from "./binding";
type Options = Parameters<
  typeof createPostgresToolLedger<AgentSandboxResult>
>[0];
export type AgentSandboxSqlClient = Options["runner"];
const safe = (name: string) => {
  if (!/^[a-z_][a-z0-9_]{0,48}$/.test(name)) throw Error("Invalid schema");
  return name;
};
export const agentSandboxPostgresSchemaSql = (schema = "agent_sandbox") => {
  const ns = safe(schema);
  return (
    TOOL_LEDGER_SCHEMA_SQL +
    `;
 CREATE SCHEMA IF NOT EXISTS ${ns};
 CREATE TABLE IF NOT EXISTS ${ns}.grants_v3(id text PRIMARY KEY,tenant text NOT NULL,digest text NOT NULL);
 DO $migration$ BEGIN
 IF to_regclass('${ns}.capability_usage') IS NOT NULL THEN
   INSERT INTO ${ns}.grants_v3(id,tenant,digest) SELECT DISTINCT grant_id,'legacy','blocked' FROM ${ns}.capability_usage ON CONFLICT DO NOTHING;
 END IF;
 IF to_regclass('${ns}.operations') IS NOT NULL THEN
   INSERT INTO ${ns}.grants_v3(id,tenant,digest) SELECT DISTINCT grant_id,'legacy','blocked' FROM ${ns}.operations ON CONFLICT DO NOTHING;
 END IF;
 END $migration$;
 CREATE TABLE IF NOT EXISTS ${ns}.revocations_v3(tenant text NOT NULL,id text NOT NULL,operator text NOT NULL,reason text NOT NULL,at timestamptz DEFAULT now(),PRIMARY KEY(tenant,id));
 CREATE TABLE IF NOT EXISTS ${ns}.requests_v3(grant_id text REFERENCES ${ns}.grants_v3,request_id text,capability text NOT NULL,digest text NOT NULL,PRIMARY KEY(grant_id,request_id));
 CREATE INDEX IF NOT EXISTS usage_v3 ON ${ns}.requests_v3(grant_id,capability);`
  );
};
export function createPostgresAgentSandboxOperationStore({
  client,
  schema = "agent_sandbox",
  results,
  leaseMs = 300000,
}: {
  client: AgentSandboxSqlClient;
  schema?: string;
  results: Options["results"];
  leaseMs?: number;
}): AgentSandboxOperationStore {
  const ns = safe(schema);
  if (!results?.save || !results.load || !client?.transaction)
    throw Error("Protected result storage required");
  return {
    durable: true,
    revoke: (id, tenant, operator, reason) =>
      client.transaction(async (tx) => {
        if (![id, tenant, operator, reason].every(valid))
          throw Error("Revocation requires evidence");
        await tx.query(
          `INSERT INTO ${ns}.revocations_v3(tenant,id,operator,reason) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [tenant, id, operator, reason],
        );
      }),
    active: (b) =>
      client.transaction(
        async (tx) =>
          (
            await tx.query(
              `SELECT 1 FROM ${ns}.grants_v3 WHERE id=$1 AND digest=$2 AND tenant=$3 AND NOT EXISTS(SELECT FROM ${ns}.revocations_v3 WHERE id=$1 AND tenant=$3)`,
              [b.grantId, b.grantDigest, b.tenant],
            )
          ).rows.length === 1,
      ),
    begin: (b) =>
      client.transaction(async (tx) => {
        const id = b.grantId;
        await tx.query(
          `INSERT INTO ${ns}.grants_v3 VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET id=excluded.id`,
          [id, b.tenant, b.grantDigest],
        );
        const grant = (
          await tx.query(
            `SELECT digest FROM ${ns}.grants_v3 WHERE id=$1 FOR UPDATE`,
            [id],
          )
        ).rows[0];
        if (grant?.digest !== b.grantDigest) throw Error("Grant conflict");
        const prior = (
          await tx.query(
            `SELECT digest FROM ${ns}.requests_v3 WHERE grant_id=$1 AND request_id=$2`,
            [id, b.requestId],
          )
        ).rows[0];
        if (prior) {
          if (prior.digest !== b.requestDigest) throw Error("Request conflict");
          return;
        }
        const row = (
          await tx.query(
            `SELECT count(*) AS n FROM ${ns}.requests_v3 WHERE grant_id=$1 AND capability=$2`,
            [id, b.capabilityId],
          )
        ).rows[0];
        if (!(Number(row?.n) < b.maxUses))
          throw Error("Capability use limit exceeded");
        await tx.query(`INSERT INTO ${ns}.requests_v3 VALUES($1,$2,$3,$4)`, [
          id,
          b.requestId,
          b.capabilityId,
          b.requestDigest,
        ]);
      }),
    ledger(b) {
      const ledger = createPostgresToolLedger<AgentSandboxResult>({
        runner: client,
        results,
        tenant: b.tenant,
        account: b.account,
        leaseMs,
      });
      return {
        ...ledger,
        async resolve(review) {
          validateReview(b, review);
          const match = await client.transaction(
            async (tx) =>
              await tx.query(
                `SELECT 1 FROM ${ns}.requests_v3 r JOIN ${ns}.grants_v3 g ON r.grant_id=g.id WHERE g.id=$1 AND g.tenant=$2 AND g.digest=$3 AND r.request_id=$4 AND r.digest=$5 AND r.capability=$6`,
                [
                  b.grantId,
                  b.tenant,
                  b.grantDigest,
                  b.requestId,
                  b.requestDigest,
                  b.capabilityId,
                ],
              ),
          );
          if (!match.rows.length) throw Error("Wrong operation");
          await ledger.resolve(review);
        },
      };
    },
  };
}
