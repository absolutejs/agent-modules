import {
  createMemoryAgentInboxStore,
  type AgentInboxStore,
  type AgentInboxOptions,
} from "../src";
export const actor = { tenantId: "t", userId: "u", agentId: "a" };
export const target = {
  ...actor,
  agent: {
    descriptorId: "d",
    descriptorVersion: "1",
    descriptorDigest: "hash",
  },
  goal: "deliver",
  budget: {
    actions: 2,
    costMicros: 0,
    spendMinor: 0,
    inputTokens: 10,
    outputTokens: 10,
    wallTimeMs: 5000,
  },
};
export const sub = {
  id: "sub",
  target,
  source: "source",
  stream: "s",
  kinds: ["kind"],
  enabled: true,
  createdAt: new Date(0).toISOString(),
  maxAttempts: 3,
  messageTtlMs: 60000,
};
export const event = {
  source: "source",
  kind: "kind",
  eventId: "one",
  body: new Uint8Array([1]),
  headers: new Headers(),
};
export const schedule = {
  id: "clock",
  target,
  source: "clock",
  kind: "tick",
  payload: { test: true },
  enabled: true,
  createdAt: sub.createdAt,
  nextAt: sub.createdAt,
  intervalMs: 10000,
  maxAttempts: 3,
  messageTtlMs: 1000,
};
export const config = (
  store: AgentInboxStore = createMemoryAgentInboxStore(),
) =>
  ({
    actor,
    mode: "synthetic" as const,
    store,
    verifyActor: () => true,
    authorize: () => true,
    verifiers: {
      source: {
        id: "source",
        verify: async ({ eventId, kind, source, headers, body }) => ({
          valid: true as const,
          tenantId: "t",
          source,
          kind,
          eventId,
          stream: headers.get("stream") ?? "s",
          payload: { test: body[0] },
        }),
      },
    },
  }) satisfies AgentInboxOptions;
