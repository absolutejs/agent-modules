import { expect, test } from "bun:test";
import type { PgTable } from "drizzle-orm/pg-core";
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

import { claim } from "./fixtures";
test("insert and select schema require event identity", () => {
  expect(exportedTables).toHaveLength(2);
  const row = {
    tenantId: "a",
    subject: "b",
    scope: "c",
    eventId: "d",
    source: "e",
    receiptDigest: "f",
    evidenceId: "g",
    document: {
      claim,
      status: "active",
      history: [],
      recordedAt: claim.issuedAt,
    },
  };
  for (const schema of [
    AgentReputationEvidenceInsertSchema,
    AgentReputationEvidenceSelectSchema,
  ]) {
    expect(Value.Check(schema, row)).toBe(true);
    expect(Value.Check(schema, { ...row, eventId: undefined })).toBe(false);
  }
});
