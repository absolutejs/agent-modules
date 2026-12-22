export type ReputationTarget = {
  tenantId: string;
  subject: string;
  version: string;
  descriptorDigest: string;
  scope: string;
};
export type AgentReputationEvidence = ReputationTarget & {
  confidence: number;
  evidenceId: string;
  eventId: string;
  source: string;
  expiresAt: string;
  issuedAt: string;
  issuer: string;
  kind: string;
  receiptDigest: string;
  value: number;
};
export type ReputationReview = {
  operator: string;
  reason: string;
  evidence: string;
};
export type ReputationDecision = ReputationReview & {
  at: string;
  action: "revoke" | "dispute" | "restore" | "import";
};
export type StoredAgentReputationEvidence = {
  claim: AgentReputationEvidence;
  recordedAt: string;
  history: ReputationDecision[];
  status: "active" | "revoked" | "disputed";
};
export type AgentReputationAssessment = ReputationTarget & {
  confidence: number;
  evidenceCount: number;
  issuerCount: number;
  generatedAt: string;
  negativeWeight: number;
  positiveWeight: number;
  score: number;
  observations: number;
};
export type AgentReputationStore = {
  get(
    tenant: string,
    id: string,
  ): Promise<StoredAgentReputationEvidence | undefined>;
  list(target: ReputationTarget): Promise<StoredAgentReputationEvidence[]>;
  put(row: StoredAgentReputationEvidence): Promise<boolean>;
  update(
    row: StoredAgentReputationEvidence,
    revision: number,
  ): Promise<boolean>;
};
export type AgentReputationCredential = {
  "@context": ["https://www.w3.org/ns/credentials/v2", string];
  credentialSubject: AgentReputationAssessment & { id: string };
  id: string;
  issuer: string;
  type: ["VerifiableCredential", "AgentReputationCredential"];
  validFrom: string;
  validUntil: string;
};
type Decide<T> = (input: T) => boolean | Promise<boolean>;
export type AgentReputationServiceOptions = {
  halfLifeMs?: number;
  issuerWeights?: Record<string, number>;
  maxEvidencePerIssuer?: number;
  now?: () => number;
  priorStrength?: number;
  store: AgentReputationStore;
  tenantId: string;
  maxAgeMs: number;
  verifyEvidence: Decide<AgentReputationEvidence>;
  authorize: Decide<{
    action: "record" | "assess" | "revoke" | "dispute" | "restore" | "import";
    target: ReputationTarget;
    claim?: AgentReputationEvidence;
    review?: ReputationReview;
    revision?: number;
  }>;
};
