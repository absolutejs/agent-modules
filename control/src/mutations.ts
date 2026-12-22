import type { ToolApproval, ToolLedger } from "@absolutejs/reliability";
import type { Operator } from "./index";
import { recordAgentControlCall } from "./healthLog";
export type ControlMutation = {
  action: string;
  target: string;
  operationId: string;
  input: unknown;
  operator: Operator;
};
export type AuthorizeMutation = (
  operation: ControlMutation,
) => Promise<{ ledger: ToolLedger<unknown>; approval: ToolApproval }>;
export const valid = (v: unknown, max = 256): v is string =>
  typeof v === "string" && !!v.trim() && v.length <= max && !v.includes("\0");
export async function readMutation(request: Request, limit = 4096) {
  const reader = request.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder("utf8", { fatal: true });
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      limit -= value.byteLength;
      if (limit < 0) return;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function mutate(
  options: {
    authorize: (
      r: Request,
    ) => Operator | undefined | Promise<Operator | undefined>;
    authorizeMutation: AuthorizeMutation;
  },
  request: Request,
  required: string,
  op: ControlMutation,
  handler: (key: string) => Promise<unknown>,
  expiresAt?: number,
) {
  const { operator, operationId, target, action } = op;
  if (
    ![operator.id, operator.tenantId, operationId, target].every((v) =>
      valid(v),
    )
  )
    return new Response("Invalid mutation", { status: 400 });
  const fresh = async () => {
    const current = await options.authorize(request);
    return (
      !request.signal.aborted &&
      current?.id === operator.id &&
      current.tenantId === operator.tenantId &&
      current.scopes.includes(required) &&
      (expiresAt === undefined || expiresAt > Date.now())
    );
  };
  try {
    const { approval, ledger } = await options.authorizeMutation(
      structuredClone(op),
    );
    if (
      ledger?.durable !== true ||
      approval?.tenant !== operator.tenantId ||
      approval.account !== operator.id ||
      !valid(approval.authorizationId) ||
      !valid(approval.businessKey) ||
      !Number.isSafeInteger(approval.expiresAt) ||
      approval.expiresAt <= Date.now() ||
      !(await fresh())
    )
      return new Response("Forbidden", { status: 403 });
    const fingerprint = JSON.stringify({
      action,
      target,
      tenant: operator.tenantId,
      operator: operator.id,
      input: op.input,
    });
    const result = await recordAgentControlCall(
      "operations",
      "operations.execute",
      () =>
        ledger.execute(
          {
            approval: structuredClone(approval),
            fingerprint,
            name: "control:" + action,
            signal: request.signal,
          },
          async (key) => {
            if (!(await fresh()) || approval.expiresAt <= Date.now())
              throw Error("Expired authorization");
            return handler(key);
          },
        ),
      undefined,
      (error) =>
        error instanceof Error &&
        error.message.startsWith("Idempotency key reused"),
    );
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json(
      { error: "Operation refused or requires reviewed recovery" },
      { status: 409 },
    );
  }
}
