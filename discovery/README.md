# @absolutejs/agent-discovery

Signed, searchable, provider-neutral discovery for AI agents.

The canonical descriptor schema is live at
<https://absolutejs.github.io/agents/schemas/agent-discovery/v1.json>. Version
0.2 also understands Arazzo and WebMCP interfaces. The original
`absolutejs.com` schema identifier remains verifiable during migration, but new
documents emitted with `ABSOLUTE_AGENT_SCHEMA` use the live immutable URL.

One descriptor publishes an agent through several interoperable surfaces:

- `/.well-known/absolute-agent.json` — full signed capability descriptor
- `/.well-known/absolute-agents.json` — multi-agent index
- `/.well-known/agent-card.json` — A2A 1.0 projection
- `/.well-known/absolute-agent.jsonld` — Schema.org JSON-LD projection
- `/agents.txt` — concise model- and human-readable index
- `/agents-sitemap.xml` — crawler index

Descriptors expose capabilities, effects, scopes, interfaces, authentication
metadata, languages, payment protocols, examples, publisher identity, and key
discovery. They are signed through a KMS/HSM-ready seam and can be indexed by
the in-memory or PostgreSQL registry without choosing an auth or model provider.

```ts
import {
  createAgentDiscoveryHandler,
  signAgentDocument,
} from "@absolutejs/agent-discovery";

const signed = await signAgentDocument(document, kmsSigner);
const discover = createAgentDiscoveryHandler({ documents: [signed] });

export default { fetch: discover };
```

## Secure crawling

`fetchAgentDocument` requires an injected fetch implementation. In production,
use `@absolutejs/egress` so DNS resolution, redirects, private networks, byte
limits, and credential injection remain host-controlled. Discovery never treats
publisher text as instructions or proof of authorization.

## Registry

### Migrating to 0.3

Stop all writers, back up existing listings and review owners, descriptor times and historical removals. Apply `agentDiscoveryPostgresSchemaSql()` in the original schema. If a legacy agents table exists, run `migrateAgentDiscovery({client,review})` once using a transaction-capable client and authenticated operator, reason and evidence reference. Legacy IDs and update times remain blocked until reviewed publication with a fresh verification. No previous verified flag transfers. Old physical deletions cannot be reconstructed from this table. Deny those identities in host policy from independent history before reopening. Keep the old table read-only.

```ts
const registry = createAgentRegistry({
  store: createPostgresAgentRegistry({ client }),
  verifier,
  authorize,
  maxSignatureAgeMs: 86_400_000,
});
const record = await registry.resolveDelegation({
  scope,
  id,
  version,
  digest,
  capability,
  type,
  endpoint,
});
```

Use an independently pinned verifier. The host must check current publisher authority, exact descriptor digest, every key and algorithm, expiry, revocation, every permitted endpoint and operation. For delegation also check the authenticated tenant, user, agent and run, capability, effects and exact destination. For removal, restoration, migration and ownership transfer authenticate the operator and validate review evidence against the previous revision and proposed change. Keep review metadata private. Only trusted hosts may access stores directly.

Lookup and search recheck current policy and hide unverifiable listings. Cursor pages scan up to 100 IDs in order and rank matches within each page. Continue while a cursor is present, including empty pages. Updates require strictly increasing UTC updatedAt. Renew unchanged descriptors with a newer signature. Memory storage is for tests. PostgreSQL records durable removal history.

Discovery documents and projections are snapshots. A transport response or a signature check alone grants no permission. Fetch only approved exact HTTPS descriptor URLs via bounded egress. Recheck the exact pin via `resolveDelegation` immediately before dispatch, then enforce the host's action grants independently.

`createAgentRegistryHandler` serves registry metadata at
`/.well-known/absolute-agent-registry.json` and search, lookup, and submission at
`/v1/agents`. Publishing is deny-by-default until the host supplies an
`authorizePublish` hook; accepted submissions still have to pass signature and
descriptor verification. Registries can advertise federation feeds so independent
indexes can exchange verified records without introducing a central provider.

## Health checks

`@absolutejs/agent-discovery/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentDiscoveryHealthChecks } from "@absolutejs/agent-discovery/health";

const checker = createHealthChecker({
  checks: createAgentDiscoveryHealthChecks(),
});
```

| Check                      | Fails when                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| `agent_discovery_registry` | The registry store keeps failing.                                                                      |
| `agent_discovery_verifier` | The signature verifier keeps throwing. A signature found invalid doesn't count.                        |
| `agent_discovery_submit`   | Submitting to a registry keeps failing. A 401 fails at once.                                           |
| `agent_discovery_fetch`    | Degraded. Agent hosts keep failing to connect or answering 5xx. A 404 or a bad document doesn't count. |

`createAgentRegistry`, verification, `submitAgentDocument` and
`fetchAgentDocument` record their calls; nothing to wire. Messages carry method
names and counts only, never an agent, URL or key. Options: `windowMs` (15 min),
`failAfter` (3), `graceMs` (2 min), `exclude`, `describe`, `group`.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "discovery" };

agentDiscoveryPostgresSchemaSql(tables);
// and `schema: tables` when you create a store
```

The tables are then made in the connection's own schema, as `discovery_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
