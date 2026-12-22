import { schemaIdentifier } from "./schemaIdentifier";
import { defineImplementation, defineManifest } from "@absolutejs/manifest";
import { Type } from "typebox";

export const manifest = defineManifest<Record<string, never>>()({
  contract: 2,
  discovery: {
    audiences: ["agent-hosts", "trust-registries"],
    intents: [
      "assess agent reputation",
      "issue agent reputation evidence",
      "verify reputation credentials",
    ],
    keywords: [
      "agents",
      "reputation",
      "evidence",
      "credentials",
      "revocation",
      "trust",
    ],
    protocols: ["W3C Verifiable Credentials 2.0"],
  },
  identity: {
    accent: "#eab308",
    category: "ai",
    description:
      "Reviewed tenant and descriptor scoped reputation with source event deduplication and an optional live denial gate with verified issuers, expiration, revocation, time decay, issuer caps, confidence, PostgreSQL durability, and W3C Verifiable Credentials 2.0 adapters.",
    docsUrl: "https://github.com/absolutejs/agent-modules/tree/main/reputation",
    name: "@absolutejs/agent-reputation",
    tagline: "Trust portable evidence, not a gameable global score.",
  },
  product: {
    blocks: [
      {
        category: "ai",
        componentExport: "AgentReputationEvidence",
        description:
          "Show scoped, expiring, issuer-capped reputation evidence without turning it into authorization.",
        frameworks: ["react", "client"],
        id: "agent_reputation_evidence",
        props: Type.Object({
          agentId: Type.String({ minLength: 1 }),
          scope: Type.String({ minLength: 1 }),
        }),
        title: "Agent reputation evidence",
      },
    ],
    events: [
      {
        description:
          "Emitted when verified reputation evidence is issued, revoked, or expires.",
        id: "reputation_evidence_changed",
        schema: Type.Object({
          agentId: Type.String(),
          evidenceId: Type.String(),
          state: Type.Union([
            Type.Literal("issued"),
            Type.Literal("revoked"),
            Type.Literal("expired"),
          ]),
        }),
        source: "package",
        title: "Reputation evidence changed",
      },
    ],
  },
  implements: [
    defineImplementation<never>()({
      contract: "agent-reputation/store",
      factory: "createMemoryAgentReputationStore",
      from: "@absolutejs/agent-reputation",
      title: "In memory (development only)",
      wiring: {
        code: "createMemoryAgentReputationStore()",
        imports: [
          {
            from: "@absolutejs/agent-reputation",
            names: ["createMemoryAgentReputationStore"],
          },
        ],
      },
    }),
    defineImplementation<never>()({
      contract: "agent-reputation/store",
      factory: "createDrizzleAgentReputationStore",
      from: "@absolutejs/agent-reputation/drizzle",
      requires: {
        peers: [
          {
            name: "drizzle-orm",
            range: ">=1.0.0-rc.6 <2",
            reason: "Typed Postgres reputation evidence persistence",
          },
        ],
        services: [
          {
            description: "Scoped agent reputation evidence ledger",
            id: "postgres",
          },
        ],
      },
      title: "Drizzle Postgres (production, including Neon)",
      wiring: {
        code: "createDrizzleAgentReputationStore({ db })",
        imports: [
          {
            from: "@absolutejs/agent-reputation/drizzle",
            names: ["createDrizzleAgentReputationStore"],
          },
        ],
      },
    }),
    defineImplementation<
      Parameters<
        typeof import("./postgres").createPostgresAgentReputationStore
      >[0]
    >()({
      contract: "agent-reputation/store",
      factory: "createPostgresAgentReputationStore",
      from: "@absolutejs/agent-reputation",
      title: "PostgreSQL query client",
      requires: {
        services: [
          {
            id: "postgres",
            description: "Scoped evidence in the direct PostgreSQL schema",
          },
        ],
      },
      settings: Type.Object({
        schema: Type.Optional(
          Type.String({
            pattern: schemaIdentifier.source,
            default: "agent_reputation",
            description: "Schema created by agentReputationPostgresSchemaSql",
          }),
        ),
      }),
      wiring: {
        code: "createPostgresAgentReputationStore({ client, ...${settings} })",
        imports: [
          {
            from: "@absolutejs/agent-reputation",
            names: ["createPostgresAgentReputationStore"],
          },
        ],
      },
    }),
  ],
  settings: Type.Object({}),
  slots: {
    store: {
      configPath: "$self",
      contract: "agent-reputation/store",
      description:
        "Where verified, expiring, and revocable reputation evidence lives",
      known: [
        "@absolutejs/agent-reputation#createMemoryAgentReputationStore",
        "@absolutejs/agent-reputation#drizzle",
        "@absolutejs/agent-reputation#createPostgresAgentReputationStore",
      ],
      required: true,
    },
  },
  wiring: [
    {
      description:
        "Create the scoped evidence store used by the reputation service.",
      id: "default",
      server: {
        code: "const agentReputationStore = ${slot.store};",
        imports: [],
        placement: "module-scope",
      },
      title: "Create the reputation evidence store",
    },
  ],
});
