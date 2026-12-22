import { defineManifest } from "@absolutejs/manifest";
import { Type } from "typebox";
export const manifest = defineManifest()({
  contract: 2,
  discovery: {
    audiences: ["agent-hosts", "automation-builders"],
    intents: [
      "trigger agents from webhooks",
      "schedule agent work",
      "retry agent events",
    ],
    keywords: [
      "agents",
      "webhooks",
      "schedules",
      "triggers",
      "retries",
      "dead-letters",
    ],
    protocols: ["HTTP Webhooks", "AbsoluteJS Agent Runtime"],
  },
  identity: {
    name: "@absolutejs/agent-inbox",
    category: "automation",
    tagline: "Wake agents from verified events, not ambient polling.",
    description:
      "Durable verified webhooks, event subscriptions, interval schedules, encrypted payloads, atomic fanout, fenced attempts, reviewed recovery, and agent-runtime handoff.",
    docsUrl: "https://github.com/absolutejs/agent-modules/tree/main/inbox",
    accent: "#06b6d4",
  },
  integration: {
    description:
      "The host must supply durable transactions, actor and permission checks, protected codecs, source verification, expiry sweeps and evidence review.",
    mode: "code-first",
  },
  settings: Type.Object({}),
  wiring: [],
});
