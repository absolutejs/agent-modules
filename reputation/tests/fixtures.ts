import { createAgentReputation, type AgentReputationStore } from "../src";
export const target = {
  tenantId: "a",
  subject: "mailer",
  scope: "send",
  descriptorDigest: "sha256:" + "0".repeat(64),
  version: "1",
};
export const claim = {
  ...target,
  source: "system",
  eventId: "1",
  issuer: "alice",
  evidenceId: "1",
  confidence: 1,
  value: 1,
  kind: "receipt",
  receiptDigest: "sha256:" + "1".repeat(64),
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 600000).toISOString(),
};
export const review = {
  operator: "bob",
  reason: "checked",
  evidence: "ticket",
};
export const options = {
  tenantId: "a",
  authorize: () => true,
  verifyEvidence: () => true,
  maxAgeMs: 600000,
};
export const service = (store: AgentReputationStore) =>
  createAgentReputation({ ...options, store });
