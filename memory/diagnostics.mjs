// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  {
    from: "@absolutejs/agent-memory",
    name: "createAgentMemory",
    methods: ["put", "get"],
  },
];
function inspect(input, { absent, unknown }) {
  function memory(r, c) {
    if (!c.method) {
      r.callback("now", true);
      r.text("epoch");
      if (r.get("mode") === "live" && c.objectLiteral?.("store")) {
        const durable = r.get("store.durable");
        if (durable === unknown) r.pending.add("store.durable");
        else if (durable !== true)
          r.errors.add("Live memory requires durable storage");
      }
      return;
    }
    const write = c.method === "put";
    const field = (key) =>
      write
        ? r.get(key)
        : c.argumentLiteral(
            key.startsWith("actor.") ? 0 : 1,
            key.split(".")[1],
          );
    for (const id of ["tenantId", "userId", "agentId", "runId"]) {
      const actor = field("actor." + id),
        scope = field("scope." + id);
      if (id !== "runId" || actor !== absent)
        text(r, "actor." + id, actor, true);
      if (id === "tenantId" || scope !== absent)
        text(r, "scope." + id, scope, true);
      if (typeof scope === "string" && actor !== unknown && scope !== actor)
        r.errors.add("Memory scope differs from actor " + id);
      if (
        (id === "userId" || id === "agentId") &&
        scope === absent &&
        c.receiverLiteral?.("authorizeShared") === absent
      )
        r.errors.add("Shared memory needs authorizeShared");
    }
    const namespace = field("scope.namespace");
    text(r, "scope.namespace", namespace, true);
    if (namespace === "*")
      r.errors.add("Reserve wildcard namespace for administration");
    text(r, "key", write ? r.get("key") : c.argumentLiteral(2), true);
    if (!write) return;
    const request = r.get("requestId"),
      epoch = c.receiverLiteral?.("epoch");
    text(r, "requestId", request, true);
    if (
      typeof epoch === "string" &&
      typeof request === "string" &&
      (!request.startsWith(epoch + ":") || request.length <= epoch.length + 1)
    )
      r.errors.add("Use the configured request epoch and a nonempty suffix");
    const version = r.get("expectedVersion"),
      id = r.get("expectedId");
    if (
      version !== unknown &&
      id !== unknown &&
      (version === absent) !== (id === absent)
    )
      r.errors.add("Pair expectedVersion with expectedId");
    if (version !== absent) bound(r, "expectedVersion", version, 2147483645);
    if (id !== absent) text(r, "expectedId", id, true);
    if (r.get("sensitivity") !== absent)
      choice(r, "sensitivity", r.get("sensitivity"), [
        "internal",
        "public",
        "personal",
        "secret",
      ]);
    for (const k of ["source", "digest"])
      text(r, "provenance." + k, r.get("provenance." + k), true);
    choice(r, "source type", r.get("provenance.sourceType"), [
      "user",
      "agent",
      "tool",
      "web",
      "file",
      "memory",
      "system",
    ]);
    instant(r, "provenance.retrievedAt");
    if (
      r.get("expiresAt") !== absent ||
      typeof c.receiverLiteral?.("maxTtlMs") === "number"
    )
      instant(r, "expiresAt");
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
  function bound(r, key, value, max, min = 1) {
    if (value === unknown) r.pending.add(key);
    else if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < min ||
      value > max
    )
      r.errors.add("Invalid " + key + " range");
  }
  function choice(r, key, v, values) {
    if (v === unknown) r.pending.add(key);
    else if (typeof v !== "string" || !values.includes(v))
      r.errors.add("Unsupported " + key);
  }
  function instant(r, key) {
    const value = r.get(key);
    if (value === unknown) r.pending.add(key);
    else if (
      typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)
    )
      r.errors.add("Use a valid UTC timestamp for " + key);
  }
  memory(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agent-memory diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
