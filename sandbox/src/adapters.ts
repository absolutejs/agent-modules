import { builtin } from "./admission";
import {
  createEgressFetch,
  createEgressPolicy,
  createPinnedHttpsTransport,
  resolvePublicDns,
  type EgressTransport,
  type EgressResolver,
} from "@absolutejs/egress";
import { authorizeAgentSandboxAction } from "./policy";
import type { AgentSandboxAdapter } from "./types";
export function createFetchAgentSandboxAdapter(
  options: {
    fixtures?: { transport: EgressTransport; resolver: EgressResolver };
  } = {},
): AgentSandboxAdapter {
  const { fixtures } = options;
  if (
    Object.keys(options).some((k) => k !== "fixtures") ||
    (fixtures && (!fixtures.transport || !fixtures.resolver))
  )
    throw Error("Use pinned Egress");
  return builtin({
    syntheticOnly: !!fixtures,
    async execute({
      capability,
      action,
      signal,
      beforeDispatch,
      resolveCredential,
    }) {
      if (capability.kind !== "http" || action.kind !== "http")
        throw Error("HTTP adapter received another action kind");
      authorizeAgentSandboxAction(capability, action);
      const url = new URL(action.url);
      const maxResponseBytes = capability.maxResponseBytes ?? 1048576;
      const transport =
        fixtures?.transport ?? createPinnedHttpsTransport({ maxResponseBytes });
      let redirected = false,
        credentialError: unknown;
      const request = createEgressFetch({
        maxResponseBytes,
        maxRequestBytes: capability.maxRequestBytes ?? 1048576,
        maxRedirects: 0,
        policy: createEgressPolicy({
          allowedHosts: [url.hostname],
          allowedPorts: [Number(url.port || 443)],
          allowedMethods: [action.method],
          resolver: fixtures?.resolver ?? resolvePublicDns,
        }),
        credentials: async () => {
          const entries: Array<[string, string]> = [];
          for (const [header, alias] of Object.entries(
            action.credentials ?? {},
          ))
            entries.push([
              header,
              await resolveCredential(alias).catch((e) => {
                credentialError = e;
                throw e;
              }),
            ]);
          return Object.fromEntries(entries);
        },
        transport: async (req, decision, limits) => {
          await beforeDispatch();
          req.signal.throwIfAborted();
          const response = await transport(req, decision, limits);
          if (response.status >= 300 && response.status < 400) {
            redirected = true;
            void response.body?.cancel().catch(() => {});
            throw Error("Redirect denied");
          }
          return response;
        },
      });
      try {
        const response = await request(url, {
          method: action.method,
          body:
            action.body === undefined
              ? undefined
              : typeof action.body === "string"
                ? action.body
                : new Uint8Array(action.body),
          headers: action.headers,
          signal,
          redirect: "manual",
        });
        return { status: response.status, body: await response.text() };
      } catch (error) {
        if (credentialError) throw credentialError;
        if (
          error instanceof Error &&
          error.message === "Response exceeds byte limit"
        )
          throw Error("HTTP response exceeds grant");
        if (redirected)
          throw Error("HTTP redirects are denied by the sandbox adapter");
        throw error;
      }
    },
  });
}
