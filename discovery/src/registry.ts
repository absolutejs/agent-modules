import type {
  AgentDiscoveryDocument,
  AgentRecord,
  AgentRegistryStore,
  AgentSearchQuery,
  AgentSearchResult,
  DiscoveryVerifier,
  SignedAgentDiscoveryDocument,
} from "./types";
import { verifyAgentDocument } from "./signatures";
import { watchAgentDiscoveryCalls } from "./healthLog";

const normalized = (value: string) =>
  value.toLocaleLowerCase().normalize("NFKC");
const tokens = (value: string) =>
  normalized(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
const includesEvery = (
  haystack: readonly string[] | undefined,
  needles: readonly string[] | undefined,
) =>
  !needles?.length ||
  needles.every((needle) =>
    haystack?.some((candidate) => normalized(candidate) === normalized(needle)),
  );

const searchable = (agent: AgentDiscoveryDocument) =>
  [
    agent.name,
    agent.description,
    ...(agent.tags ?? []),
    ...(agent.categories ?? []),
    ...agent.capabilities.flatMap((capability) => [
      capability.id,
      capability.title,
      capability.description,
      ...(capability.tags ?? []),
    ]),
  ].join(" ");

export const matchesAgent = (record: AgentRecord, query: AgentSearchQuery) => {
  const agent = record.signed.document;
  if (query.verifiedOnly && !record.verified) return false;
  if (!includesEvery(agent.tags, query.tags)) return false;
  if (!includesEvery(agent.categories, query.categories)) return false;
  if (!includesEvery(agent.languages, query.languages)) return false;
  if (!includesEvery(agent.paymentProtocols, query.paymentProtocols))
    return false;
  if (
    query.interfaces?.length &&
    !query.interfaces.every((type) =>
      agent.interfaces.some((entry) => entry.type === type),
    )
  )
    return false;
  if (query.capability) {
    const wanted = normalized(query.capability);
    if (
      !agent.capabilities.some((capability) =>
        normalized(
          `${capability.id} ${capability.title} ${capability.description}`,
        ).includes(wanted),
      )
    )
      return false;
  }
  const wantedTokens = tokens(query.text ?? "");
  const candidate = normalized(searchable(agent));
  return wantedTokens.every((token) => candidate.includes(token));
};

export const scoreAgent = (
  record: AgentRecord,
  query: AgentSearchQuery,
): AgentSearchResult => {
  const agent = record.signed.document;
  const wanted = tokens(query.text ?? "");
  const name = normalized(agent.name);
  const id = normalized(agent.id);
  const matched: string[] = [];
  let score = record.verified ? 20 : 0;
  for (const token of wanted) {
    if (name === token) {
      score += 100;
      matched.push("exact-name");
    } else if (name.includes(token)) {
      score += 30;
      matched.push("name");
    }
    if (id.includes(token)) {
      score += 20;
      matched.push("id");
    }
    if (agent.tags?.some((tag) => normalized(tag) === token)) {
      score += 16;
      matched.push("tag");
    }
    if (
      agent.capabilities.some((capability) =>
        normalized(`${capability.id} ${capability.title}`).includes(token),
      )
    ) {
      score += 14;
      matched.push("capability");
    }
    if (normalized(agent.description).includes(token)) {
      score += 4;
      matched.push("description");
    }
  }
  return {
    agent,
    verified: record.verified,
    digest: record.digest,
    revision: record.revision,
    score,
    matched: [...new Set(matched)],
  };
};

import { sha256, canonicalJson } from "./canonical";
import { validText, validateAgentDocument } from "./validation";
import type {
  RegistryEntry,
  RegistryReview,
  AgentDelegation,
  AgentRegistryApproval,
  AgentRegistryPolicy,
} from "./types";
const copy = structuredClone;
function assert(ok: unknown): asserts ok {
  if (!ok) throw Error("Discovery approval denied or stale");
}
export const createMemoryAgentRegistry = (): AgentRegistryStore => {
  const records = new Map<string, RegistryEntry>();
  return {
    async get(id) {
      return copy(records.get(id));
    },
    async commit(row, expected) {
      if (
        (records.get(row.id)?.revision ?? 0) !== expected ||
        row.revision !== expected + 1
      )
        return false;
      records.set(row.id, copy(row));
      return true;
    },
    async list(after, limit) {
      return [...records.keys()]
        .filter((id) => id > after)
        .sort()
        .slice(0, limit)
        .map((id) => copy(records.get(id)!));
    },
  };
};
function reviewRequired(review?: RegistryReview) {
  assert(
    review &&
      validText(review.operator) &&
      validText(review.reason) &&
      validText(review.evidence),
  );
}
function fresh(s: SignedAgentDiscoveryDocument, time: number, max: number) {
  assert(
    Number.isSafeInteger(time) &&
      time >= 0 &&
      !validateAgentDocument(s.document, time).length,
  );
  assert(
    s.signatures.every(
      (k) =>
        Date.parse(k.createdAt) <= time &&
        time - Date.parse(k.createdAt) < max &&
        (k.expiresAt === undefined || Date.parse(k.expiresAt) > time),
    ),
  );
}
export const createAgentRegistry = ({
  store,
  verifier,
  authorize,
  maxSignatureAgeMs,
  now = Date.now,
}: AgentRegistryPolicy & { store: AgentRegistryStore }) => {
  assert(
    typeof verifier?.verify === "function" &&
      typeof authorize === "function" &&
      Number.isSafeInteger(maxSignatureAgeMs) &&
      maxSignatureAgeMs > 0,
  );
  const db = watchAgentDiscoveryCalls("registry", store, { prefix: "store." });
  async function approve(input: AgentRegistryApproval) {
    let ok = false;
    try {
      ok = await authorize(copy(input));
    } catch {}
    assert(ok === true);
  }
  async function verify(s: SignedAgentDiscoveryDocument) {
    assert(Buffer.byteLength(canonicalJson(s)) <= 262144);
    const result = await verifyAgentDocument(s, verifier, now()).catch(() => {
      throw Error("Discovery verification unavailable");
    });
    assert(result.ok);
    fresh(s, now(), maxSignatureAgeMs);
    return result;
  }
  async function current(
    row: RegistryEntry | undefined,
    id: string,
    delegation?: AgentDelegation,
  ): Promise<AgentRecord | undefined> {
    if (!row || row.state !== "active" || !row.signed) return;
    try {
      const signed = copy(row.signed),
        { document: d, signatures } = signed;
      assert(
        row.id === id &&
          d.id === id &&
          row.publisherId === d.publisher.id &&
          row.digest === (await sha256(d)) &&
          row.updatedAt === d.updatedAt,
      );
      await verify(signed);
      if (delegation) {
        const x = delegation;
        assert(
          x.id === id &&
            x.version === d.version &&
            x.digest === row.digest &&
            d.interfaces.some(
              (i) => i.url === x.endpoint && i.type === x.type,
            ) &&
            d.capabilities.some((c) => c.id === x.capability),
        );
        assert(
          [
            x.scope.tenantId,
            x.scope.userId,
            x.scope.agentId,
            x.scope.runId,
          ].every(validText),
        );
      }
      await approve({
        operation: delegation ? "delegate" : "read",
        previous: row,
        document: d,
        signatures,
        digest: row.digest,
        delegation,
      });
      assert((await db.get(id))?.revision === row.revision);
      fresh(signed, now(), maxSignatureAgeMs);
      return {
        signed,
        verified: true,
        digest: row.digest,
        revision: row.revision,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
      };
    } catch {
      return;
    }
  }
  async function publish(
    input: SignedAgentDiscoveryDocument,
    approval?: RegistryReview,
  ) {
    const signed = copy(input),
      review = copy(approval),
      { document: d, signatures } = signed;
    const verification = await verify(signed);
    const id = d.id,
      previous = await db.get(id),
      digest = await sha256(d);
    let operation: AgentRegistryApproval["operation"] = "publish";
    if (previous) {
      const delta = Date.parse(d.updatedAt) - Date.parse(previous.updatedAt);
      assert(
        delta > 0 ||
          (delta === 0 &&
            digest === previous.digest &&
            previous.state !== "removed"),
      );
      if (previous.state !== "active")
        operation = previous.state === "legacy" ? "migrate" : "restore";
      else if (d.publisher.id !== previous.publisherId) operation = "transfer";
      if (operation !== "publish") reviewRequired(review);
    }
    await approve({
      operation,
      previous,
      document: d,
      signatures,
      digest,
      review,
    });
    const at = now(),
      seen = new Date(at).toISOString();
    fresh(signed, at, maxSignatureAgeMs);
    const expected = previous?.revision ?? 0;
    if (
      previous?.state === "active" &&
      canonicalJson(previous.signed) === canonicalJson(signed)
    ) {
      assert((await db.get(id))?.revision === expected);
      return verification;
    }
    if (previous?.state === "active" && previous.digest === digest) {
      const newest = (s: SignedAgentDiscoveryDocument) =>
        Math.max(...s.signatures.map((k) => Date.parse(k.createdAt)));
      assert(newest(signed) > newest(previous.signed!));
    }
    assert(
      await db.commit(
        {
          id,
          revision: expected + 1,
          digest,
          state: "active",
          publisherId: d.publisher.id,
          updatedAt: d.updatedAt,
          firstSeenAt: previous?.firstSeenAt ?? seen,
          lastSeenAt: seen,
          signed,
          ...(review ? { review } : {}),
        },
        expected,
      ),
    );
    return verification;
  }
  return {
    publish,
    async get(id: string) {
      assert(validText(id));
      return current(await db.get(id), id);
    },
    async resolveDelegation(request: AgentDelegation) {
      const x = copy(request);
      assert(validText(x.id));
      const row = await current(await db.get(x.id), x.id, x);
      assert(row);
      return row;
    },
    async remove(id: string, approval: RegistryReview) {
      const review = copy(approval);
      reviewRequired(review);
      const previous = await db.get(id);
      assert(previous && previous.state !== "removed");
      await approve({
        operation: "remove",
        previous,
        digest: previous.digest,
        review,
      });
      const { signed, ...base } = previous;
      assert(
        await db.commit(
          {
            ...base,
            state: "removed",
            review,
            lastSeenAt: new Date(now()).toISOString(),
            revision: previous.revision + 1,
          },
          previous.revision,
        ),
      );
      return true;
    },
    async search(raw: AgentSearchQuery) {
      const query = copy(raw),
        limit = query.limit ?? 20;
      assert(Number.isInteger(limit) && limit >= 1 && limit <= 100);
      let after = query.cursor
        ? Buffer.from(query.cursor, "base64url").toString()
        : "";
      if (query.cursor)
        assert(
          validText(after) &&
            Buffer.from(after).toString("base64url") === query.cursor,
        );
      const results: AgentSearchResult[] = [];
      let scanned = 0;
      while (scanned < 100 && results.length < limit) {
        const rows = await db.list(after, Math.min(16, 100 - scanned));
        if (!rows.length) break;
        for (const row of rows) {
          after = row.id;
          scanned++;
          const record = await current(row, row.id);
          if (record && matchesAgent(record, query))
            results.push(scoreAgent(record, query));
          if (results.length === limit) break;
        }
      }
      results.sort(
        (a, b) => b.score - a.score || a.agent.id.localeCompare(b.agent.id),
      );
      const more = after && (await db.list(after, 1)).length;
      return {
        results,
        ...(more
          ? { nextCursor: Buffer.from(after).toString("base64url") }
          : {}),
      };
    },
  };
};
