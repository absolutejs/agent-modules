# @absolutejs/agent-sandbox

Sandbox 0.3 mediates agent actions under an expiring grant. Create one broker per verified run. Keep its scope, adapters, keys, review APIs and result store on the trusted server. Never run untrusted JavaScript inside the supervisor.

## Migrating from 0.2

1. Stop old workers, reconcile unfinished operations with their providers and retire old grants at the issuer. Apply `agentSandboxPostgresSchemaSql()` in a transaction after a backup. It installs Reliability's shared tool tables and Sandbox v3 grant, usage and revocation records. It blocks grant IDs found in the old operations and capability usage tables. Restrict access to historical plaintext and archive it under your retention policy. Never replay or copy it into the new ledger.
2. Implement a Reliability-compatible transaction runner on one PostgreSQL database. Supply protected, read-after-write result storage with save(key, value) and load(key). Retain objects through the replay horizon. Reliability verifies the stored digest. The memory store is only for explicit synthetic fixtures.
3. Replace wildcard HTTP grants, raw fetch callbacks, process credentials and argument prefixes. Grant exact HTTPS origins, uppercase methods and canonical paths. HTTP allows only accept, content-type, if-match and if-none-match caller headers. Bind authorization or x-api-key to approved aliases. Use lowercase names. Egress validates all resolved addresses, pins the TLS connection and refuses redirects. A fixture transport requires synthetic mode. Responses expose status and body to the host projector. The agent receives only projected JSON. Literal credential echoes are refused. Encoded or transformed secrets require a host allowlist.
4. Install Agent 0.46 if using the facade. Run standalone Doctor 0.69 with `--agent-sandbox --production` or `--agent` for facade imports. Stop workers and reconcile claims before rollback. Earlier binaries cannot safely interpret these operations.

## Trusted host wiring

```ts
const store = createPostgresAgentSandboxOperationStore({
  client: transactionRunner,
  results: protectedObjects,
});
const broker = createAgentSandbox({
  scope: { actor, agent, runId },
  store,
  adapters: { http: createFetchAgentSandboxAdapter() },
  verifyGrant: verifySignedGrant,
  authorize: approveExactAction,
  checkActive: checkRunAndRevocation,
  resolveCredential: readScopedHttpSecret,
  project(value) {
    const status = (value as { status?: unknown }).status;
    if (typeof status !== "number") throw Error("Unexpected response");
    return { status };
  },
});
const result = await broker.execute({ grant, action, signal });
```

Bind actor (tenantId, userId, agentId and any delegationId), agent (descriptorId, descriptorVersion and descriptorDigest) and runId to authenticated server state. Validate issuer, proof, time and delegated rights. Issue a globally unique grant ID and immutable signed data. Use stable request IDs. A capability defaults to one use, with at most one million. A reserved request keeps its use even on failure. Reuse the exact grant and action to retrieve a completed result while still authorized. A changed request is refused. Keep the same logical action under the same IDs.

The host authorize function receives the exact grant, action, computed binding and any outer Billing permit. Require a fresh authorizationId and expiresAt in epoch milliseconds. Return kind "no-cost" only for trusted free work. For kind "paid", supply a durable Billing 0.27 policy with the same authorizationId, an enforced maximum and independent final usage evidence. Apply Billing's spend schema and configure the provider budget first. Have Billing approve the exact request and return binding.requestDigest. For kind "execution", verify the enclosing Execution authorization and supply its permitId and authorizationId. Its requestDigest must match the sandbox action. Do not open another paid run.

checkActive must verify current permissions, revocation and run status for the exact authorization. Revoke a grant durably with store.revoke(grantId, tenantId, operator, reason). Active work receives an abort signal. Cancellation cannot reverse accepted work. Custom adapters require an explicit verifyIsolation implementation in production. They must enforce resource bounds, honor the signal and await beforeDispatch immediately before any external effect. Custom adapters and their isolation checks are trusted code.

## Recovery

Compute `b = sandboxBinding(grant, action, scope)` from the verified original request. On the trusted operator service, inspect `await store.ledger(b).pending()` for the matching event.eventId equal to b.businessKey. Pending rows may take until lease expiry to appear. Fence old workers and verify ownership, the exact attempt, provider evidence and Billing status. Never treat a timeout as proof of no effect.

Call `store.ledger(b).resolve` with businessKey, the returned reviewId, authenticated actor, reason, evidence and decision. Use "confirm" with the verified projected result and exact receipt, or "no-effect" after verified non-application. A new attempt then needs a new authorization ID and, for paid work, a fresh Billing run. Nothing is automatically replayed. Keep unresolved work held if evidence is missing. Use stable server keys to retain protected results and grant history.

## Linux adapters

- Build `native/workspace.c` on Linux 5.6 or later with `cc -O2 -Wall -Wextra -Werror -o /opt/agent-workspace native/workspace.c`. Install it outside the workspace, owned by a trusted administrator without setuid. Supply `createLinuxWorkspaceAdapter({ root, helper })` with absolute paths. Run the supervisor as an unprivileged account. Its private root and any pre-provisioned directories must be owned by that account with mode 0700. Use one private filesystem with quotas and no concurrent untrusted local writers. Tenant and run IDs determine the directory. File paths are virtual absolute paths. The helper uses openat2, refuses links and mount crossings, returns base64 reads and commits bounded writes by rename and fsync. Parent directories must exist. Reconcile any abandoned temporary files before removal.
- Use `createLinuxProcessAdapter({ image, supervisor })` with a preloaded, audited image pinned by SHA-256 digest and a stable supervisor label. Scope each process grant to that image, exact executable paths, exact argument vectors and working directories. Approve only fixed, reviewed commands. Images must include /usr/bin/timeout supporting -s KILL, have no declared volumes and no environment beyond PATH. The supervisor requires trusted local Docker access at /var/run/docker.sock, Linux cgroup v2 and seccomp. Never pass Docker access to an agent. The isolated command runs as UID/GID 65534 without networking beyond loopback, host mounts, process secrets, added privileges or writable root. Defaults are 64 MiB, 0.25 CPU, 16 processes, five seconds and 64 KiB of combined output. Containers share the host kernel. Use a stronger boundary for hostile workloads. Call adapter.reap() on startup and periodically to remove expired containers after supervisor loss. Keep each supervisor label exclusive.
- HTTP and filesystem byte limits default to 1 MiB and cap at 4 MiB. Projected JSON defaults to 1 MiB, including base64 overhead. Broker timeout defaults to 30 seconds and caps at two minutes. Keep the ledger lease longer than the broker deadline. Set host quotas on concurrent runs, workspace disk usage and storage retention.

Run `bash scripts/verifyPostgres.sh` and `bash scripts/verifyLinux.sh` with the pinned fixture images already available. These tests use synthetic data.

## Health checks

`@absolutejs/agent-sandbox/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgentSandboxHealthChecks } from "@absolutejs/agent-sandbox/health";

const checker = createHealthChecker({
  checks: createAgentSandboxHealthChecks(),
});
```

| Check                       | Fails when                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `agent_sandbox_store`       | The operation store keeps failing.                                                                    |
| `agent_sandbox_grants`      | `verifyGrant` keeps throwing. A grant found invalid doesn't count.                                    |
| `agent_sandbox_credentials` | `resolveCredential` keeps failing.                                                                    |
| `agent_sandbox_adapters`    | Degraded. An adapter keeps failing its actions. A refused redirect or oversized answer doesn't count. |

`createAgentSandbox` records its calls; nothing to wire. Use limits and an
action already running do not count. Messages carry action kinds, methods and
counts only, never a grant, URL or credential. Options: `windowMs` (15 min),
`failAfter` (3), `graceMs` (2 min), `exclude`, `describe`, `group`.

## 0.4 migration and managed hosts

Run the pinned standalone Doctor as the unprivileged supervisor. Start with
`absolute-doctor --agent-sandbox --host --fix --dry-run`. Remove `--dry-run`
to provision a private ~/.absolutejs-sandbox, install the verified helper,
load the signed tagless image offline and run a disposable identity probe.
Repeat without --fix for a live readiness check. A preview skips execution
of the identity probe. Never run workspace code as root.

```ts
import { createManagedSandboxRuntime } from "@absolutejs/agent-sandbox";
const runtime = await createManagedSandboxRuntime({ supervisor: "jobs-east" });
// Use runtime.image in the verified grant. Pass runtime.adapters to
// createAgentSandbox with the durable store and host checks above.
// On shutdown, await runtime.close().
```

The signed x64 and arm64 Linux images accept only /usr/bin/id with -u and
/usr/bin/text-stats with one argument, working directory /. No shell is
included. Pin a trusted custom Docker image by repository digest for other
tools. With backend "gvisor", Docker must have runsc installed. The default
backend selects runc explicitly. Use a dedicated trusted host and reserve
Docker daemon access for the supervisor. The host owns OS updates and disk
capacity. On Ubuntu 24.04, review scripts/setup-linux.sh docker or microvm
before running the script as administrator with --apply. It uses apt and
leaves group membership, access control and kernel approval to operators.

For x64 KVM select backend "microvm" and supply kernel { path, sha256 } for
a reviewed Linux bzImage with built-in initramfs and serial console support.
Run inspectSandboxHost(options, { fix: true }) before startup. Grants bind
the signed tools and kernel digest. Each call boots QEMU with one vCPU,
192 MiB RAM, no disk or NIC, a private serial channel, a bounded lifetime
and no software fallback. Only the two bundled commands are supported.

Start with an empty state directory under a private, supervisor-owned
parent on local Linux storage. Migrate old files offline after verifying
ownership and content. Never merge old flat scope directories into the
tenant tree. The managed helper uses per-tenant locking and enforces
logical byte and entry limits across all runs (64 MiB and 4096 by default)
and per run (16 MiB and 1024). Directories count, including run directories
against tenant limits. Empty directories can remain after failed writes.
Reserve additional space for metadata and temporary writes. Keep quota
settings identical across supervisors. Only the supervisor may write here.
The legacy helper interface remains manual. Reissue grants after changing
the image. Supervision limits concurrent calls to two by default, sweeps
expired Docker containers at startup and every 30 seconds and suspends
admission on sweep failure. Keep a stable exclusive supervisor label.

Release maintainers build with Zig 0.17.1, ZIG_LIB_DIR pointing at its lib
directory and python3 scripts/bundle.py /secure/signing-key. The detached
Ed25519 manifests bind architecture, version, source, binary and image
digests. Verify npm provenance and trust the pinned package before use.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "sandbox" };

agentSandboxPostgresSchemaSql(tables);
// and `schema: tables` when you create a store
```

The tables are then made in the connection's own schema, as `sandbox_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
