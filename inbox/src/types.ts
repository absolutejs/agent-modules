export type AgentIdentityPin = {
  descriptorId: string;
  descriptorVersion: string;
  descriptorDigest: string;
};
export type AgentInboxBudget = {
  actions: number;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
  spendMinor: number;
  wallTimeMs: number;
};
export type AgentInboxTarget = {
  tenantId: string;
  userId: string;
  agentId: string;
  agent: AgentIdentityPin;
  budget: AgentInboxBudget;
  goal: string;
};
export type AgentInboxActor = Pick<
  AgentInboxTarget,
  "tenantId" | "userId" | "agentId"
>;
type Trigger = {
  id: string;
  target: AgentInboxTarget;
  source: string;
  enabled: boolean;
  createdAt: string;
  maxAttempts: number;
  messageTtlMs: number;
};
export type AgentInboxSubscription = Trigger & {
  stream: string;
  kinds: string[];
};
export type AgentScheduleInput = Trigger & {
  payload: unknown;
  kind: string;
  intervalMs: number;
  nextAt: string;
};
export type AgentSchedule = Omit<AgentScheduleInput, "payload">;
export type AgentInboxStatus =
  | "pending"
  | "leased"
  | "started"
  | "review"
  | "completed"
  | "cancelled"
  | "expired"
  | "dead_letter";
export type AgentInboxMessage = {
  id: string;
  origin: "subscriptions" | "schedules";
  subscriptionId: string;
  target: AgentInboxTarget;
  source: string;
  stream: string;
  sourceEventId: string;
  kind: string;
  provenance: { verifiedBy: string; verifiedAt: string };
  status: AgentInboxStatus;
  attempts: number;
  maxAttempts: number;
  notBefore: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  attemptId?: string;
  leaseExpiresAt?: string;
  workerId?: string;
  cancelRequested?: boolean;
  runId?: string;
  cancellationForwarded?: boolean;
};
export type AgentInboxEvent = {
  source: string;
  eventId: string;
  kind: string;
  body: Uint8Array;
  headers: Headers;
};
export type AgentInboxVerifier = {
  id: string;
  verify(input: AgentInboxEvent): Promise<
    | { valid: false }
    | {
        valid: true;
        tenantId: string;
        source: string;
        stream: string;
        eventId: string;
        kind: string;
        payload: unknown;
      }
  >;
};
type CodecContext = {
  target: AgentInboxTarget;
  messageId: string;
  purpose: "message" | "schedule";
};
export type AgentInboxCodec = {
  encode(value: unknown, context: CodecContext): Promise<unknown>;
  decode(value: unknown, context: CodecContext): Promise<unknown>;
};
export type AgentInboxReview = {
  id: string;
  attemptId: string;
  decision: "completed" | "no_effect";
  evidence: string;
  reason: string;
  approvalId?: string;
};
export type AgentInboxAccess = {
  actor: AgentInboxActor;
  event?: { source: string; stream: string; kind: string; eventId: string };
  operation:
    | "subscribe"
    | "schedule"
    | "enable"
    | "disable"
    | "list"
    | "ingest"
    | "tick"
    | "claim"
    | "dispatch"
    | "cancel"
    | "review"
    | "sweep"
    | "reconcile";
  target?: AgentInboxTarget;
  message?: AgentInboxMessage;
  trigger?: AgentSchedule | AgentInboxSubscription;
  review?: AgentInboxReview;
};
export type AgentInboxDelivery = {
  message: AgentInboxMessage;
  payload: unknown;
  signal: AbortSignal;
};
export type AgentInboxHandler = (input: AgentInboxDelivery) => Promise<unknown>;
export type StoredInboxMessage = AgentInboxMessage & {
  encodedPayload?: unknown;
  payloadDigest?: string;
  runtimeDigest?: string;
  approvals?: string[];
};
export type InboxRows = {
  subscriptions: AgentInboxSubscription & { revision: number };
  schedules: AgentSchedule & { revision: number; encodedPayload: unknown };
  messages: StoredInboxMessage;
  events: { id: string; binding: string; ids: string[] };
  quarantine: { id: string };
  reviews: AgentInboxReview & { operator: AgentInboxActor; at: string };
};
export type InboxTable = keyof InboxRows;
export type InboxFilter = {
  actor?: AgentInboxActor;
  source?: string;
  stream?: string;
  kind?: string;
  enabled?: boolean;
  status?: AgentInboxStatus;
  due?: string;
  recover?: string;
  origin?: AgentInboxMessage["origin"];
  subscriptionId?: string;
  active?: boolean;
};
export type AgentInboxTransaction = {
  get<K extends InboxTable>(
    table: K,
    id: string,
  ): Promise<InboxRows[K] | undefined>;
  list<K extends InboxTable>(
    table: K,
    filter: InboxFilter,
    limit: number,
  ): Promise<InboxRows[K][]>;
  save<K extends InboxTable>(
    table: K,
    id: string,
    row: InboxRows[K],
  ): Promise<void>;
};
export type AgentInboxStore = {
  durable: boolean;
  transaction<T>(
    tenantId: string,
    work: (tx: AgentInboxTransaction) => Promise<T>,
  ): Promise<T>;
};
