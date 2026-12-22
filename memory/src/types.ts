export type AgentMemoryScope = {
  tenantId: string;
  namespace: string;
  userId?: string;
  agentId?: string;
  runId?: string;
};
export type AgentMemoryActor = {
  tenantId: string;
  userId: string;
  agentId: string;
  runId?: string;
  delegationId?: string;
};
export type AgentMemoryProvenance = {
  source: string;
  sourceType: "user" | "agent" | "tool" | "web" | "file" | "memory" | "system";
  retrievedAt: string;
  digest: string;
  parentDigests?: string[];
  proof?: unknown;
  taints?: string[];
};
export type AgentMemoryRecord<Value = unknown> = {
  id: string;
  key: string;
  scope: AgentMemoryScope;
  value: Value;
  provenance: AgentMemoryProvenance;
  sensitivity: "public" | "internal" | "personal" | "secret";
  version: number;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  createdBy: AgentMemoryActor;
};
export type StoredAgentMemoryRecord = Omit<AgentMemoryRecord, "value"> & {
  encodedValue: unknown;
};
export type AgentMemoryOperation =
  | "read"
  | "write"
  | "delete"
  | "search"
  | "list"
  | "erase"
  | "prune"
  | "sync"
  | "migrate";
export type AgentMemoryAccess = {
  operation: AgentMemoryOperation;
  actor: AgentMemoryActor;
  scope: AgentMemoryScope;
  key?: string;
  record?: AgentMemoryRecord;
};
export type AgentMemoryAuthorizer = (
  access: AgentMemoryAccess,
) => boolean | Promise<boolean>;
export type AgentMemoryCodec = {
  encode(value: unknown, context: MemoryContext): Promise<unknown>;
  decode(value: unknown, context: MemoryContext): Promise<unknown>;
};
export type MemoryContext = Pick<
  AgentMemoryRecord,
  "scope" | "key" | "id" | "version"
>;
export type AgentMemoryIndexJob = {
  tenantId: string;
  id: string;
  version: number;
  operation: "upsert" | "remove";
};
export type AgentMemorySearchIndex = {
  destination: string;
  versioned: true;
  project: (record: AgentMemoryRecord) => Promise<unknown> | unknown;
  apply: (
    change: AgentMemoryIndexJob & { projection?: unknown; expiresAt?: string },
    signal: AbortSignal,
  ) => Promise<void>;
  search: (
    input: { scope: AgentMemoryScope; query: string; limit: number },
    signal: AbortSignal,
  ) => Promise<{ id: string; version: number; score: number }[]>;
};
export type MemoryFence = {
  tenantId: string;
  epoch: string;
  destination: string;
  generation: number;
};
export type MemoryWrite = {
  subjects: string[];
  record: StoredAgentMemoryRecord;
  request: string;
  binding: string;
  expectedVersion?: number;
  fence: MemoryFence;
};
export type MemoryRemoval =
  | { kind: "subject"; userId: string }
  | { kind: "expiry"; now: string; limit: number }
  | {
      kind: "key";
      scope: AgentMemoryScope;
      key: string;
      id: string;
      version: number;
    };
export type AgentMemoryStore = {
  durable: boolean;
  fence(
    tenantId: string,
    epoch: string,
    destination: string,
  ): Promise<MemoryFence>;
  put(input: MemoryWrite): Promise<StoredAgentMemoryRecord>;
  get(
    scope: AgentMemoryScope,
    key: string,
  ): Promise<StoredAgentMemoryRecord | undefined>;
  byId(
    tenantId: string,
    id: string,
  ): Promise<StoredAgentMemoryRecord | undefined>;
  list(
    scope: AgentMemoryScope,
    limit: number,
  ): Promise<StoredAgentMemoryRecord[]>;
  listRecords(input: {
    tenantId: string;
    limit: number;
  }): Promise<StoredAgentMemoryRecord[]>;
  remove(fence: MemoryFence, where: MemoryRemoval): Promise<number>;
  pending(tenantId: string): Promise<number>;
  jobs(tenantId: string, limit: number): Promise<AgentMemoryIndexJob[]>;
  finish(job: AgentMemoryIndexJob, success: boolean): Promise<void>;
};
