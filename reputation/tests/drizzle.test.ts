import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { drizzle as bunSqlDrizzle } from "drizzle-orm/bun-sql";
import { drizzle } from "drizzle-orm/pglite";
import { createDrizzleAgentReputationStore } from "../src/drizzle";

describe("Drizzle agent reputation store", () => {
  test("persists scoped evidence and revokes it once", async () => {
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
    const store = createDrizzleAgentReputationStore({
      db: drizzle({ client }),
    });
    const evidence = {
      confidence: 0.9,
      evidenceId: "evidence-1",
      expiresAt: "2027-01-01T00:00:00.000Z",
      issuedAt: "2026-07-23T00:00:00.000Z",
      issuer: "did:web:certifier.example",
      kind: "conformance",
      recordedAt: "2026-07-23T00:01:00.000Z",
      scope: "website-builder",
      subject: "agent:builder-1",
      value: 0.8,
      verified: true,
    };

    await store.put(evidence);
    expect(await store.get(evidence.evidenceId)).toEqual(evidence);
    expect(await store.list(evidence.subject, evidence.scope)).toEqual([
      evidence,
    ]);

    const revokedAt = "2026-07-23T00:02:00.000Z";
    expect(await store.revoke(evidence.evidenceId, revokedAt)).toBe(true);
    expect(await store.revoke(evidence.evidenceId, revokedAt)).toBe(false);
    expect(await store.get(evidence.evidenceId)).toEqual({
      ...evidence,
      revokedAt,
    });
    await client.close();
  });
});

const databaseUrl = process.env.DATABASE_URL;

describe("Drizzle agent reputation store on bun-sql", () => {
  test.skipIf(!databaseUrl)(
    "stores the document as a jsonb object and reads timestamptz columns",
    async () => {
      const client = new SQL(databaseUrl!);
      const db = bunSqlDrizzle({ client });
      const rollback = new Error("expected rollback");
      try {
        await db.transaction(async (transaction) => {
          await transaction.execute(sql`
            CREATE TEMP TABLE agent_reputation_evidence (
              document jsonb NOT NULL,
              evidence_id text PRIMARY KEY,
              expires_at timestamptz,
              issued_at timestamptz NOT NULL,
              issuer text NOT NULL,
              revoked_at timestamptz,
              scope text NOT NULL,
              subject text NOT NULL
            ) ON COMMIT DROP
          `);
          const store = createDrizzleAgentReputationStore({ db: transaction });
          const evidence = {
            confidence: 0.9,
            evidenceId: "evidence-bun-sql",
            expiresAt: "2027-01-01T00:00:00.000Z",
            issuedAt: "2026-07-23T00:00:00.000Z",
            issuer: "did:web:certifier.example",
            kind: "conformance",
            recordedAt: "2026-07-23T00:01:00.000Z",
            scope: "website-builder",
            subject: "agent:builder-1",
            value: 0.8,
            verified: true,
          };
          await store.put(evidence);
          const [shape] = await transaction.execute<{ kind: string }>(
            sql`select jsonb_typeof(document) as kind from agent_reputation_evidence where evidence_id = ${evidence.evidenceId}`,
            "objects",
          );
          expect(shape?.kind).toBe("object");
          expect(await store.get(evidence.evidenceId)).toEqual(evidence);
          const revokedAt = "2026-07-23T00:02:00.000Z";
          expect(await store.revoke(evidence.evidenceId, revokedAt)).toBe(true);
          expect(await store.list(evidence.subject, evidence.scope)).toEqual([
            { ...evidence, revokedAt },
          ]);
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      } finally {
        await client.close();
      }
    },
  );
});

test("direct PostgreSQL recipe persists evidence and exposes revocation without Drizzle", async () => {
  const {
    agentReputationPostgresSchemaSql,
    createPostgresAgentReputationStore,
  } = await import("../src/postgres");
  const { manifest } = await import("../src/manifest");
  const impl = manifest.implements?.find(
    (i) => i.factory === "createPostgresAgentReputationStore",
  );
  expect(impl?.from).toBe("@absolutejs/agent-reputation");
  const client = new PGlite();
  try {
    const schema = "ledger_test";
    await client.exec(agentReputationPostgresSchemaSql(schema));
    const store = createPostgresAgentReputationStore({ client, schema });
    const evidence = {
      confidence: 0.9,
      evidenceId: "sample",
      issuedAt: "2026-07-23T00:00:00.000Z",
      issuer: "did:web:issuer.example",
      kind: "conformance",
      recordedAt: "2026-07-23T00:01:00.000Z",
      scope: "build",
      subject: "agent:sample",
      value: 0.8,
      verified: true,
    };
    await store.put(evidence);
    expect(await store.get(evidence.evidenceId)).toEqual(evidence);
    expect(await store.list(evidence.subject, "other")).toEqual([]);
    expect(
      await store.revoke(evidence.evidenceId, "2026-07-23T00:02:00.000Z"),
    ).toBe(true);
    expect(
      (await store.list(evidence.subject, evidence.scope))[0]?.revokedAt,
    ).toBeTruthy();
  } finally {
    await client.close();
  }
}, 15000);
