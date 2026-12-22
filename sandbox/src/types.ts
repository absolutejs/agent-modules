export type AgentIdentityPin = {
  descriptorId: string;
  descriptorVersion: string;
  descriptorDigest: string;
};

export type HttpCapability = {
  id: string;
  kind: "http";
  origins: string[];
  methods: string[];
  pathPrefixes: string[];
  /** Exact header name to permitted broker credential aliases. */
  credentialBindings?: Record<string, string[]>;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxUses?: number;
};

export type FilesystemCapability = {
  id: string;
  kind: "filesystem";
  roots: Array<{ path: string; access: "read" | "write" | "read-write" }>;
  maxWriteBytes?: number;
  maxReadBytes?: number;
  maxUses?: number;
};

export type ProcessCapability = {
  id: string;
  kind: "process";
  image: string;
  executables: string[];
  arguments: string[][];
  workingDirectories: string[];

  timeoutMs?: number;
  maxOutputBytes?: number;
  maxUses?: number;
};

export type AgentCapability =
  | HttpCapability
  | FilesystemCapability
  | ProcessCapability;

export type AgentCapabilityGrant = {
  id: string;
  runId: string;
  actor: {
    tenantId: string;
    userId: string;
    agentId: string;
    delegationId?: string;
  };
  agent: AgentIdentityPin;
  issuedAt: string;
  expiresAt: string;
  capabilities: AgentCapability[];
  issuer: string;
  proof?: unknown;
};

export type HttpAction = {
  kind: "http";
  capabilityId: string;
  requestId: string;
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  credentials?: Record<string, string>;
};

export type FilesystemAction = {
  kind: "filesystem";
  capabilityId: string;
  requestId: string;
  operation: "read" | "write";
  path: string;
  data?: string | Uint8Array;
};

export type ProcessAction = {
  kind: "process";
  capabilityId: string;
  requestId: string;
  executable: string;
  args: string[];
  cwd: string;
};

export type AgentSandboxAction = HttpAction | FilesystemAction | ProcessAction;

export type AgentSandboxReceipt = {
  grantDigest: string;
  authorizationId: string;
  id: string;
  grantId: string;
  runId: string;
  requestId: string;
  capabilityId: string;
  kind: AgentSandboxAction["kind"];
  requestDigest: string;
  outputDigest: string;
  startedAt: string;
  completedAt: string;
};

export type AgentSandboxResult = {
  output: unknown;
  receipt: AgentSandboxReceipt;
};

export type Scope = Pick<AgentCapabilityGrant, "runId" | "actor" | "agent">;
export type Binding = {
  runId: string;
  kind: AgentSandboxAction["kind"];
  grantId: string;
  grantDigest: string;
  capabilityId: string;
  requestId: string;
  requestDigest: string;
  tenant: string;
  account: string;
  businessKey: string;
  maxUses: number;
};
export type Review = {
  businessKey: string;
  reviewId: string;
  actor: string;
  reason: string;
  evidence: string;
} & (
  | { decision: "confirm"; result: AgentSandboxResult }
  | { decision: "no-effect" }
);
export type Ledger =
  import("@absolutejs/reliability").ToolLedger<AgentSandboxResult> & {
    resolve(review: Review): Promise<void>;
    pending(): Promise<{ event: { eventId: string }; reviewId: string }[]>;
  };
export type AgentSandboxOperationStore = {
  durable: boolean;
  begin(b: Binding): Promise<void>;
  active(b: Binding): Promise<boolean>;
  revoke(
    grantId: string,
    tenant: string,
    operator: string,
    reason: string,
  ): Promise<void>;
  ledger(b: Binding): Ledger;
};
export type AgentSandboxAdapter = {
  syntheticOnly?: boolean;
  execute(input: {
    grant: AgentCapabilityGrant;
    capability: AgentCapability;
    action: AgentSandboxAction;
    signal: AbortSignal;
    beforeDispatch: () => Promise<void>;
    resolveCredential: (alias: string) => Promise<string>;
  }): Promise<unknown>;
};
export type AgentSandbox = {
  execute(input: {
    grant: AgentCapabilityGrant;
    action: AgentSandboxAction;
    signal?: AbortSignal;
  }): Promise<AgentSandboxResult>;
};
export type Approval = { authorizationId: string; expiresAt: number } & (
  | { kind: "no-cost" }
  | { kind: "paid"; policy: import("@absolutejs/billing/spend").SpendPolicy }
  | { kind: "execution"; permitId: string }
);
