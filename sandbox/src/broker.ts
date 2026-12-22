import { known } from "./admission";
import type {
  AgentCapabilityGrant,
  AgentSandbox,
  AgentSandboxAction,
  AgentSandboxAdapter,
  AgentSandboxOperationStore,
  AgentSandboxReceipt,
} from "./types";
import { recordAgentSandboxCall, watchAgentSandboxCalls } from "./healthLog";

/* Recorded for `@absolutejs/agent-sandbox/health`: each store wrapped once,
 * however many sandboxes share it. */
const watchedStores = new WeakMap<
  AgentSandboxOperationStore,
  AgentSandboxOperationStore
>();
const watchedStore = (store: AgentSandboxOperationStore) => {
  const known = watchedStores.get(store);
  if (known) return known;
  const watched = watchAgentSandboxCalls("store", store, { prefix: "store." });
  watchedStores.set(store, watched);
  return watched;
};
/* A credential failure is the resolver's, counted there, not the adapter's. */
const credentialFailures = new WeakSet<object>();
/* Sandbox policy refusing what a target answered is a decision. */
const POLICY_REFUSALS = new Set([
  "HTTP adapter received another action kind",
  "HTTP redirects are denied by the sandbox adapter",
  "HTTP response exceeds grant",
]);
const adapterSkip = (error: unknown) =>
  (typeof error === "object" &&
    error !== null &&
    credentialFailures.has(error)) ||
  (error instanceof Error && POLICY_REFUSALS.has(error.message));

import {
  currentSpendPermit,
  spendCall,
  withSpendRun,
  type SpendPermit,
} from "@absolutejs/billing/spend";
import { sandboxBinding, digest, valid, limit } from "./binding";
import type { Approval, Scope, Binding } from "./types";
import { isDeepStrictEqual } from "node:util";

type Request = { grant: AgentCapabilityGrant; action: AgentSandboxAction };
type Host = {
  verifyIsolation?: (
    adapter: AgentSandboxAdapter,
    request: Request,
  ) => Promise<boolean>;
  scope: Scope;
  store: AgentSandboxOperationStore;
  mode?: "production" | "synthetic";
  adapters: Partial<Record<AgentSandboxAction["kind"], AgentSandboxAdapter>>;
  verifyGrant: (grant: AgentCapabilityGrant) => boolean | Promise<boolean>;
  authorize: (
    request: Request & { binding: Binding; permit?: SpendPermit },
  ) => Promise<Approval>;
  checkActive: (
    request: Request & { authorizationId: string },
  ) => Promise<boolean>;
  project: (value: unknown, request: Request) => unknown;
  resolveCredential: (input: {
    alias: string;
    grant: AgentCapabilityGrant;
    action: AgentSandboxAction;
    signal: AbortSignal;
  }) => Promise<string>;
  timeoutMs?: number;
  maxResultBytes?: number;
  now?: () => number;
  id?: () => string;
};
export function createAgentSandbox(options: Host): AgentSandbox {
  const {
    store,
    mode = "production",
    verifyGrant,
    authorize,
    checkActive,
    project,
    resolveCredential,
    now = Date.now,
    id = () => crypto.randomUUID(),
  } = options;
  const scope = structuredClone(options.scope),
    adapters = { ...options.adapters };
  const timeout = limit(options.timeoutMs, 30000, 120000),
    size = limit(options.maxResultBytes, 1048576);
  if (
    !scope ||
    !store ||
    (mode !== "synthetic" && (!store.durable || mode !== "production")) ||
    ![verifyGrant, authorize, checkActive, project, resolveCredential].every(
      (v) => typeof v === "function",
    )
  )
    throw Error(
      "Require trusted Sandbox context, durable storage and authorization",
    );
  const operations = watchedStore(store);
  return {
    async execute(input) {
      const { signal } = input;
      const request = structuredClone({
        grant: input.grant,
        action: input.action,
      });
      const { grant, action } = request;
      const controller = new AbortController();
      const stop = AbortSignal.any([
        controller.signal,
        ...(signal ? [signal] : []),
      ]);
      const timer = setTimeout(() => controller.abort(), timeout);
      let polling: ReturnType<typeof setInterval> | undefined;
      const run = async () => {
        const b = sandboxBinding(grant, action, scope);
        const cap = grant.capabilities.find((c) => c.id === b.capabilityId)!;
        const adapter = adapters[action.kind];
        if (!adapter || (adapter.syntheticOnly && mode !== "synthetic"))
          throw Error();
        if (
          mode === "production" &&
          !known(adapter) &&
          (await options.verifyIsolation?.(
            adapter,
            structuredClone(request),
          )) !== true
        )
          throw Error();
        if (
          typeof grant.issuedAt !== "string" ||
          typeof grant.expiresAt !== "string"
        )
          throw Error();
        const issued = Date.parse(grant.issuedAt),
          expiry = Date.parse(grant.expiresAt);
        let auth: Approval | undefined;
        const verify = async () => {
          stop.throwIfAborted();
          if (
            ![issued, expiry].every(Number.isFinite) ||
            !(issued <= now() && now() < expiry) ||
            (await recordAgentSandboxCall("grants", "verify", () =>
              verifyGrant(structuredClone(grant)),
            )) !== true
          )
            throw Error();
          if (auth) {
            if (
              (await checkActive({
                ...structuredClone(request),
                authorizationId: auth.authorizationId,
              })) !== true ||
              (await operations.active(b)) !== true
            )
              throw Error();
          }
          const at = now();
          if (!(issued <= at && at < expiry && (!auth || at < auth.expiresAt)))
            throw Error();
          stop.throwIfAborted();
        };
        await verify();
        const outer = currentSpendPermit();
        auth = await authorize({
          ...structuredClone(request),
          binding: structuredClone(b),
          permit: outer && structuredClone(outer),
        });
        if (
          !auth ||
          !valid(auth.authorizationId) ||
          !Number.isSafeInteger(auth.expiresAt) ||
          auth.expiresAt <= now() ||
          !["paid", "no-cost", "execution"].includes(auth.kind) ||
          (auth.kind !== "no-cost" && !store.durable)
        )
          throw Error();
        const approval = (auth = { ...auth });
        if (
          approval.kind === "paid" &&
          (outer ||
            approval.policy.authorizationId !== approval.authorizationId)
        )
          throw Error();
        if (
          approval.kind === "execution" &&
          (!outer ||
            outer.id !== approval.permitId ||
            outer.authorizationId !== approval.authorizationId ||
            outer.requestDigest !== b.requestDigest ||
            !Number.isSafeInteger(outer.maximumMicros))
        )
          throw Error();
        await operations.begin(b);
        await verify();
        const ledger = operations.ledger(b);
        if (ledger.durable !== true) throw Error();
        const secrets = new Set<string>();
        const result = await ledger.execute(
          {
            approval: {
              tenant: b.tenant,
              account: b.account,
              businessKey: b.businessKey,
              authorizationId: approval.authorizationId,
              expiresAt: Math.min(approval.expiresAt, expiry),
            },
            name: "sandbox:" + action.kind,
            fingerprint: digest([
              b.grantDigest,
              b.requestDigest,
              approval.kind,
            ]),
            signal: stop,
          },
          async () => {
            stop.throwIfAborted();
            let checking = false;
            polling = setInterval(() => {
              if (checking || stop.aborted) return;
              checking = true;
              void verify()
                .catch(() => controller.abort())
                .finally(() => {
                  checking = false;
                });
            }, 150);
            const send = async () => {
              await verify();
              return recordAgentSandboxCall(
                "adapters",
                action.kind,
                () =>
                  adapter.execute({
                    ...structuredClone(request),
                    capability: structuredClone(cap),
                    signal: stop,
                    beforeDispatch: verify,
                    resolveCredential: async (alias) => {
                      if (
                        action.kind !== "http" ||
                        !Object.values(action.credentials ?? {}).includes(alias)
                      )
                        throw Error();
                      await verify();
                      const value = await recordAgentSandboxCall(
                        "credentials",
                        "resolve",
                        () =>
                          resolveCredential({
                            alias,
                            ...structuredClone(request),
                            signal: stop,
                          }),
                      ).catch((e: unknown) => {
                        if (e && typeof e === "object")
                          credentialFailures.add(e);
                        throw e;
                      });
                      if (
                        typeof value !== "string" ||
                        !value.trim() ||
                        value.length > 8192 ||
                        /[\r\n]/.test(value)
                      )
                        throw Error();
                      secrets.add(value);
                      await verify();
                      return value;
                    },
                  }),
                undefined,
                adapterSkip,
              );
            };
            const startedAt = new Date(now()).toISOString();
            const raw =
              approval.kind === "paid"
                ? await withSpendRun(approval.policy, () =>
                    spendCall(
                      {
                        kind: "tool",
                        route: "sandbox." + action.kind,
                        input: structuredClone(request),
                      },
                      async () => {
                        if (
                          currentSpendPermit()?.requestDigest !==
                          b.requestDigest
                        )
                          throw Error();
                        return send();
                      },
                    ),
                  )
                : await send();
            const output = structuredClone(
              await project(raw, structuredClone(request)),
            );
            const json = JSON.stringify(output);
            if (
              !json ||
              Buffer.byteLength(json) > size ||
              !isDeepStrictEqual(output, JSON.parse(json))
            )
              throw Error();
            const check = (v: unknown): void => {
              if (typeof v === "string")
                for (const s of secrets) {
                  if (v.includes(s) || v.includes(s.replace(/^Bearer /i, "")))
                    throw Error();
                }
              if (v && typeof v === "object")
                for (const [k, x] of Object.entries(v)) {
                  check(k);
                  check(x);
                }
            };
            check(output);
            const receipt: AgentSandboxReceipt = {
              id: id(),
              grantDigest: b.grantDigest,
              authorizationId: approval.authorizationId,
              grantId: b.grantId,
              capabilityId: b.capabilityId,
              kind: action.kind,
              runId: grant.runId,
              requestId: b.requestId,
              requestDigest: b.requestDigest,
              outputDigest: digest(output),
              startedAt,
              completedAt: new Date(now()).toISOString(),
            };
            return { receipt, output };
          },
        );
        await verify();
        const r = result.receipt;
        if (
          r.grantDigest !== b.grantDigest ||
          r.requestDigest !== b.requestDigest ||
          r.grantId !== b.grantId ||
          r.runId !== grant.runId ||
          r.requestId !== b.requestId ||
          r.kind !== action.kind ||
          r.capabilityId !== b.capabilityId ||
          r.outputDigest !== digest(result.output) ||
          Buffer.byteLength(JSON.stringify(result.output)) > size
        )
          throw Error();
        return structuredClone(result);
      };
      try {
        stop.throwIfAborted();
        return await Promise.race([
          run(),
          new Promise<never>((_, reject) =>
            stop.addEventListener("abort", () => reject(Error()), {
              once: true,
            }),
          ),
        ]);
      } catch {
        throw Error("Sandbox action denied or awaiting review");
      } finally {
        controller.abort();
        clearTimeout(timer);
        clearInterval(polling);
      }
    },
  };
}
