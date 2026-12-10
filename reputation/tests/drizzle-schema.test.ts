import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import type { PgTable } from "drizzle-orm/pg-core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  AgentReputationEvidenceInsertSchema,
  AgentReputationEvidenceSelectSchema,
  agentReputationDrizzleSchema,
  agentReputationEvidence,
  createDrizzleAgentReputationStore,
} from "../src/drizzle";

// Typecheck-level proof: the exported table is a drizzle-orm PgTable of the
// installed drizzle-orm (rc.6 added a required `isAlias` table config field).
const exportedTables: PgTable[] = [
  agentReputationEvidence,
  agentReputationDrizzleSchema.agentReputationEvidence,
];

describe("Drizzle agent reputation schemas", () => {
  test("exports drizzle tables", () => {
    expect(exportedTables).toHaveLength(2);
  });

  test("exports typebox 1.x schemas that validate a stored row", async () => {
    expect(Type.IsObject(AgentReputationEvidenceSelectSchema)).toBe(true);
    expect(Type.IsObject(AgentReputationEvidenceInsertSchema)).toBe(true);

    const client = new PGlite();
    await client.exec(`
      CREATE TABLE agent_reputation_evidence (
        document jsonb NOT NULL,
        evidence_id text PRIMARY KEY,
        expires_at timestamptz,
        issued_at timestamptz NOT NULL,
        issuer text NOT NULL,
        revoked_at timestamptz,
        scope text NOT NULL,
        subject text NOT NULL
      )
    `);
    const db = drizzle({ client });
    await createDrizzleAgentReputationStore({ db }).put({
      confidence: 0.9,
      evidenceId: "evidence-1",
      issuedAt: "2026-07-23T00:00:00.000Z",
      issuer: "did:web:certifier.example",
      kind: "conformance",
      recordedAt: "2026-07-23T00:01:00.000Z",
      scope: "website-builder",
      subject: "agent:builder-1",
      value: 0.8,
      verified: true,
    });
    const [row] = await db.select().from(agentReputationEvidence);

    expect(row).toBeDefined();
    expect(Value.Check(AgentReputationEvidenceSelectSchema, row)).toBe(true);
    expect(
      Value.Check(AgentReputationEvidenceSelectSchema, {
        ...row,
        issuer: 42,
      }),
    ).toBe(false);
    await client.close();
  });
});
