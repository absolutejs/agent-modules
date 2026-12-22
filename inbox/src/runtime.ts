import type {
  AgentInboxActor,
  AgentInboxMessage,
  AgentInboxTarget,
} from "./types";
import { digest, match } from "./rules";
type RunRequest = {
  actor: AgentInboxActor;
  agent: AgentInboxTarget["agent"];
  goal: string;
  budget: AgentInboxTarget["budget"];
  input: unknown;
  idempotencyKey: string;
};
type Scope = Pick<AgentInboxActor, "tenantId" | "userId">;
type Runtime = {
  start(input: RunRequest): Promise<{ id: string }>;
  inspect(
    id: string,
    scope: Scope,
  ): Promise<
    | {
        run: {
          id: string;
          actor: unknown;
          agent: unknown;
          goal: string;
          budget: unknown;
          input: unknown;
        };
      }
    | undefined
  >;
  cancel(
    id: string,
    scope: Scope,
  ): Promise<
    { id: string; status: string; cancelRequestedAt?: string } | undefined
  >;
};
export function runtimeRequest(
  m: AgentInboxMessage,
  payload: unknown,
): RunRequest {
  const { tenantId, userId, agentId, agent, goal, budget } = m.target;
  return {
    actor: { tenantId, userId, agentId },
    agent,
    goal,
    budget,
    idempotencyKey: "inbox:" + m.id,
    input: {
      payload,
      event: {
        source: m.source,
        stream: m.stream,
        kind: m.kind,
        eventId: m.sourceEventId,
        provenance: m.provenance,
      },
    },
  };
}
export function createAgentRuntimeInboxHandler(runtime: Runtime) {
  async function lookup(m: AgentInboxMessage, binding: string) {
    const id = "inbox:" + m.id;
    const { tenantId, userId } = m.target;
    const found = await runtime.inspect(id, { tenantId, userId });
    if (!found) return;
    const {
      run: { actor, agent, goal, budget, input, id: actual },
    } = found;
    match(
      actual === id &&
        digest({
          actor,
          agent,
          goal,
          budget,
          input,
          idempotencyKey: actual,
        }) === binding,
    );
    return id;
  }
  return {
    lookup,
    async submit(request: RunRequest) {
      const expected = request.idempotencyKey;
      const accepted = await runtime.start(request);
      match(accepted.id === expected);
    },
    async cancel(m: AgentInboxMessage, binding: string) {
      const id = await lookup(m, binding);
      match(id);
      const { tenantId, userId } = m.target;
      const result = await runtime.cancel(id, { tenantId, userId });
      match(
        result?.id === id &&
          (!!result.cancelRequestedAt ||
            ["cancelled", "failed", "completed"].includes(result.status)),
      );
    },
  };
}
