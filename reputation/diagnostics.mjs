// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-reputation", name: "createAgentReputation" },
  { from: "@absolutejs/agent-reputation", name: "validateAssessment" },
];
function inspect(input, { absent, unknown }) {
  function reputation(r, c) {
    const id = (v, key) => {
      text(r, key, v);
      if (
        typeof v === "string" &&
        (v.trim() !== v ||
          v.length > 256 ||
          !v.isWellFormed() ||
          /[\x00-\x1f]/.test(v))
      )
        r.errors.add("Invalid " + key);
    };
    id(r.get("tenantId"), "tenantId");
    if (c.name === "createAgentReputation") {
      r.callback("now", true);
      if (r.get("priorStrength") !== absent)
        range(r, "priorStrength", r.get("priorStrength"), 0.1, 1000000);
      if (r.get("issuerWeights") !== absent && r.object("issuerWeights")) {
        const weights = c.members?.("issuerWeights", "registry");
        if (!weights) r.pending.add("issuerWeights");
        for (const weight of weights ?? []) {
          id(weight.name ?? absent, "issuer identifier");
          range(r, "issuer weight", weight.literal("$self"), 0, 1);
        }
      }
      return;
    }
    for (const key of ["subject", "version", "scope", "descriptorDigest"])
      id(r.get(key), key);
    const digest = r.get("descriptorDigest");
    if (typeof digest === "string" && !/^sha256:[a-f0-9]{64}$/.test(digest))
      r.errors.add("Invalid descriptor digest format");
    timestamp(r, "generatedAt", r.get("generatedAt"));
    for (const key of [
      "score",
      "confidence",
      "negativeWeight",
      "positiveWeight",
    ])
      range(
        r,
        key,
        r.get(key),
        0,
        key === "score" ? 100 : key === "confidence" ? 1 : Number.MAX_VALUE,
      );
    let previous = 0;
    for (const key of ["issuerCount", "evidenceCount", "observations"]) {
      const value = r.get(key);
      range(r, key, value, 0, Number.MAX_SAFE_INTEGER, true);
      if (typeof value === "number") {
        if (value < previous)
          r.errors.add(
            "Issuer count must not exceed evidence count, and evidence count must not exceed observations",
          );
        previous = value;
      }
    }
  }
  function text(r, key, v) {
    if (v === unknown) r.pending.add(key);
    else if (typeof v !== "string" || !v.trim())
      r.errors.add("Provide nonblank " + key);
  }
  function range(r, key, v, min, max, integer = false) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      v < min ||
      v > max ||
      (integer && !Number.isSafeInteger(v))
    )
      r.errors.add("Invalid range for " + key);
  }
  function timestamp(r, key, v, past = false) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "string" ||
      !Number.isFinite(Date.parse(v)) ||
      new Date(v).toISOString() !== v ||
      (past && Date.parse(v) > Date.now())
    )
      r.errors.add("Invalid UTC timestamp for " + key);
  }
  reputation(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-reputation diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
