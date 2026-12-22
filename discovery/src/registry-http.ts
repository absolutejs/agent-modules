import { limit, deadline, readJson } from "./bounded";
import { json } from "./presentation";
import type {
  AgentRegistryMetadata,
  AgentSearchQuery,
  SignedAgentDiscoveryDocument,
} from "./types";
import {
  ABSOLUTE_AGENT_SCHEMA,
  AGENT_REGISTRY_PATH,
  AGENT_SEARCH_PATH,
} from "./types";
import { recordAgentDiscoveryRequest } from "./healthAnswers";

type Registry = {
  publish(document: SignedAgentDiscoveryDocument): Promise<unknown>;
  get(id: string): Promise<unknown>;
  search(query: AgentSearchQuery): Promise<unknown>;
};

const values = (params: URLSearchParams, key: string) => {
  const entries = params.getAll(key).flatMap((value) => value.split(","));
  return entries.length
    ? entries.map((value) => value.trim()).filter(Boolean)
    : undefined;
};

const jsonResponse = (
  value: unknown,
  status = 200,
  headers: HeadersInit = {},
) =>
  new Response(json(value), {
    status,
    headers: {
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });

export const createAgentRegistryHandler =
  ({
    registry,
    metadata,
    authorizePublish = async () => false,
    maxSubmissionBytes = 256 * 1024,
  }: {
    registry: Registry;
    metadata: Omit<
      AgentRegistryMetadata,
      "schema" | "supportedDiscoverySchemas"
    > &
      Partial<Pick<AgentRegistryMetadata, "supportedDiscoverySchemas">>;
    authorizePublish?: (
      request: Request,
      document: SignedAgentDiscoveryDocument,
    ) => boolean | Promise<boolean>;
    maxSubmissionBytes?: number;
  }) =>
  async (request: Request) => {
    const url = new URL(request.url);
    if (request.method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
          "access-control-allow-headers": "authorization, content-type",
        },
      });
    if (
      url.pathname === AGENT_REGISTRY_PATH &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const body: AgentRegistryMetadata = {
        schema: "https://absolutejs.com/schemas/agent-registry/v1",
        supportedDiscoverySchemas: metadata.supportedDiscoverySchemas ?? [
          ABSOLUTE_AGENT_SCHEMA,
        ],
        ...metadata,
      };
      return request.method === "HEAD"
        ? new Response(null, { status: 200 })
        : jsonResponse(body, 200, { "cache-control": "public, max-age=300" });
    }
    if (url.pathname !== AGENT_SEARCH_PATH)
      return new Response("Not Found", { status: 404 });
    if (request.method === "GET" || request.method === "HEAD") {
      const id = url.searchParams.get("id");
      if (id) {
        let record;
        try {
          record = await registry.get(id);
        } catch {
          return jsonResponse({ error: "lookup_failed" }, 503);
        }
        return record
          ? jsonResponse(record)
          : jsonResponse({ error: "agent_not_found" }, 404);
      }
      const limitValue = url.searchParams.get("limit");
      const query: AgentSearchQuery = {
        text: url.searchParams.get("q") ?? undefined,
        capability: url.searchParams.get("capability") ?? undefined,
        tags: values(url.searchParams, "tag"),
        categories: values(url.searchParams, "category"),
        languages: values(url.searchParams, "language"),
        interfaces: values(
          url.searchParams,
          "interface",
        ) as AgentSearchQuery["interfaces"],
        paymentProtocols: values(url.searchParams, "payment"),
        verifiedOnly: url.searchParams.get("verified") !== "false",
        limit: limitValue ? Number(limitValue) : undefined,
        cursor: url.searchParams.get("cursor") ?? undefined,
      };
      let result;
      try {
        result = await registry.search(query);
      } catch {
        return jsonResponse({ error: "search_failed" }, 400);
      }
      return request.method === "HEAD"
        ? new Response(null, { status: 200 })
        : jsonResponse(result, 200, { "cache-control": "no-store" });
    }
    if (request.method === "POST") {
      let document: SignedAgentDiscoveryDocument;
      try {
        document = await deadline(10000, (signal) =>
          readJson(
            request,
            limit(maxSubmissionBytes, 262144),
            AbortSignal.any([request.signal, signal]),
          ),
        );
      } catch (e) {
        return jsonResponse(
          { error: "invalid_submission" },
          e instanceof RangeError ? 413 : 400,
        );
      }
      try {
        if (
          (await authorizePublish(request, structuredClone(document))) !== true
        )
          throw Error();
      } catch {
        return jsonResponse({ error: "submission_not_authorized" }, 403);
      }
      try {
        const verification = await registry.publish(document);
        return jsonResponse(
          { accepted: true, id: document.document.id, verification },
          202,
          {
            location: `${AGENT_SEARCH_PATH}?id=${encodeURIComponent(document.document.id)}`,
          },
        );
      } catch {
        return jsonResponse({ error: "invalid_agent_document" }, 400);
      }
    }
    return new Response(null, {
      status: 405,
      headers: { allow: "GET, HEAD, POST, OPTIONS" },
    });
  };

export const submitAgentDocument = async ({
  registryUrl,
  document,
  fetch: fetcher,
  authorization,
}: {
  registryUrl: string;
  document: SignedAgentDiscoveryDocument;
  fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
  authorization?: string;
}) => {
  const endpoint = new URL(AGENT_SEARCH_PATH, registryUrl);
  if (endpoint.protocol !== "https:")
    throw new Error("Agent registry submission requires HTTPS");
  /* Recorded for `@absolutejs/agent-discovery/health`. */
  if (endpoint.username || endpoint.password)
    throw Error("Invalid registry endpoint");
  const id = document.document.id,
    body = json(document);
  limit(Buffer.byteLength(body), 262144);
  return deadline(10000, async (signal) => {
    const response = await recordAgentDiscoveryRequest(
      "submit",
      "submit",
      () =>
        fetcher(endpoint, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "content-type": "application/json",
            ...(authorization ? { authorization } : {}),
          },
          body,
        }),
      true,
    ).catch(() => {
      throw Error("Registry submission unavailable");
    });
    const result = await readJson(response, 16384, signal);
    if (!id || result?.id !== id || result.accepted !== true)
      throw Error("Unconfirmed registry submission");
    return { accepted: true as const, id };
  });
};
