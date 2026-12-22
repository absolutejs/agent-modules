import {
  watchOperationStore,
  type AuthorizeMutation,
  type OperationStore,
} from "../src";
export function grant(source: OperationStore): AuthorizeMutation {
  const store = watchOperationStore(source);
  return async (op) => ({
    approval: {
      tenant: op.operator.tenantId,
      account: op.operator.id,
      authorizationId: crypto.randomUUID(),
      businessKey: op.operationId,
      expiresAt: Date.now() + 60000,
    },
    ledger: {
      durable: true,
      async execute({ approval, fingerprint }, run) {
        const key = JSON.stringify([
          approval.tenant,
          approval.account,
          approval.businessKey,
        ]);
        const claim = await store.claim(key, fingerprint, Date.now(), 1000);
        if (claim.response !== undefined) return claim.response;
        if (!claim.acquired) throw Error("pending");
        const value = await run(key);
        if (!(await store.complete(key, fingerprint, value)))
          throw Error("unconfirmed");
        return value;
      },
    },
  });
}
