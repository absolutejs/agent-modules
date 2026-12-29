// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/agent-trust", name: "compileGuardedAgentContext" },
];
function inspect(input, { absent, unknown }) {
  function trust(r, c) {
    const values = c.members?.("values", "list");
    if (!values) r.pending.add("context values");
    for (const prefix of ["instructionPolicy", "dataPolicy"]) {
      if (r.get(prefix) === absent) continue;
      for (const [key, options] of Object.entries({
        allowedPurposes: [
          "instruction",
          "data",
          "tool-output",
          "memory",
          "credential",
        ],
        allowedAuthorities: [
          "system",
          "developer",
          "user",
          "delegated",
          "tool",
          "external",
          "model",
        ],
        deniedTaints: [
          "external",
          "user-controlled",
          "model-generated",
          "unverified",
          "personal",
          "secret",
          "financial",
          "executable",
          "prompt-injection-suspected",
        ],
      })) {
        const path = prefix + "." + key;
        if (key !== "allowedPurposes" && r.get(path) === absent) continue;
        const entries = c.members?.(path, "list");
        if (!entries && r.get(path) === unknown) r.pending.add(path);
        else if (!entries) r.errors.add("Use an array for " + path);
        for (const entry of entries ?? [])
          choice(r, path, entry.literal("$self"), options);
      }
    }
    for (const value of values ?? []) {
      const purpose = value.literal("purpose");
      if (purpose === unknown) {
        r.pending.add("purpose");
        continue;
      }
      const taints = value.list?.("taints");
      if (
        (!taints && value.literal("taints") === unknown) ||
        taints?.includes(unknown)
      )
        r.pending.add("context taints");
      else if (!taints) r.errors.add("Provide context taints");
      if (purpose === "credential" || taints?.includes("secret"))
        r.errors.add("Keep credentials and secret content out of context");
      const prefix =
        purpose === "instruction" ? "instructionPolicy" : "dataPolicy";
      if (
        purpose === "instruction" ||
        (r.get("dataPolicy") !== absent && c.objectLiteral?.("dataPolicy"))
      ) {
        const proof = value.literal("provenance.proof");
        if (proof === absent || proof === null)
          r.errors.add("Provide proof for guarded content");
        text(r, "provenance digest", value.literal("provenance.digest"));
        for (const [key, field] of [
          ["allowedPurposes", "purpose"],
          ["allowedAuthorities", "authority"],
        ]) {
          const allowed = c
            .members?.(prefix + "." + key, "list")
            ?.map((item) => item.literal("$self"));
          const supplied = value.literal(field);
          if (
            allowed &&
            !allowed.includes(unknown) &&
            supplied !== unknown &&
            !allowed.includes(supplied)
          )
            r.errors.add("Context " + field + " is outside " + prefix);
        }
        const denied = c.members?.(prefix + ".deniedTaints", "list");
        if (
          denied?.some(
            (item) =>
              typeof item.literal("$self") === "string" &&
              taints?.includes(item.literal("$self")),
          )
        )
          r.errors.add("Context taint denied by " + prefix);
      }
      if (purpose !== "instruction") continue;
      choice(r, "instruction authority", value.literal("authority"), [
        "system",
        "developer",
        "user",
        "delegated",
      ]);
      choice(r, "instruction source", value.literal("provenance.sourceType"), [
        "system",
        "user",
      ]);
      for (const key of ["transformations", "provenance.parentDigests"])
        if (value.items?.(key)?.length)
          r.errors.add("Derived content cannot supply instructions");
      for (const taint of taints ?? []) {
        if (taint === unknown) r.pending.add("instruction taints");
        else if (
          typeof taint === "string" &&
          [
            "external",
            "model-generated",
            "unverified",
            "prompt-injection-suspected",
            "executable",
            "secret",
          ].includes(taint)
        )
          r.errors.add("Disallowed instruction taint");
      }
    }
  }
  function choice(r, key, v, values) {
    if (v === unknown) r.pending.add(key);
    else if (typeof v !== "string" || !values.includes(v))
      r.errors.add("Unsupported " + key);
  }
  function text(r, key, value, strict = false) {
    if (value === unknown) r.pending.add(key);
    else if (
      typeof value !== "string" ||
      !value.trim() ||
      (strict &&
        (value.length > 512 ||
          /[\x00-\x1f\x7f]/.test(value) ||
          !value.isWellFormed()))
    )
      r.errors.add("Invalid " + key);
  }
  trust(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-trust diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
