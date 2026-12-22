import { test, expect } from "bun:test";
import {
  createLinuxProcessAdapter,
  createLinuxWorkspaceAdapter,
  createMemoryAgentSandboxOperationStore,
  createAgentSandbox,
  type AgentSandboxAction,
  type AgentCapability,
} from "../src";
import {
  mkdtempSync,
  symlinkSync,
  rmSync,
  readdirSync,
  linkSync,
} from "node:fs";
import { join } from "node:path";
const image =
  "alpine@sha256:3f4d6b32e26703c6082839234f43769d5046b3ac7c910033911d1e71d8cd630a";
const scope = {
  runId: "run",
  agent: {
    descriptorDigest: "signed",
    descriptorVersion: "1",
    descriptorId: "agent",
  },
  actor: { tenantId: "tenant", userId: "user", agentId: "a" },
};
const options = {
  mode: "synthetic" as const,
  scope,
  store: createMemoryAgentSandboxOperationStore(),
  verifyGrant: () => true,
  checkActive: async () => true,
  authorize: async () => ({
    kind: "no-cost" as const,
    authorizationId: crypto.randomUUID(),
    expiresAt: Date.now() + 60000,
  }),
  project: (x: unknown) => x,
  resolveCredential: async () => {
    throw Error();
  },
};
const grant = (cap: AgentCapability) => ({
  id: crypto.randomUUID(),
  ...scope,
  issuer: "host",
  issuedAt: new Date(Date.now() - 5000).toISOString(),
  expiresAt: new Date(Date.now() + 300000).toISOString(),
  capabilities: [cap],
});
const id = () => ({ capabilityId: "only", requestId: crypto.randomUUID() });
test.skipIf(!process.env.SANDBOX_HELPER)(
  "Linux workspace isolates runs, enforces read and atomic write limits and refuses links",
  async () => {
    const root = mkdtempSync("/tmp/absolute-sandbox-");
    try {
      const adapters = {
        filesystem: createLinuxWorkspaceAdapter({
          root,
          helper: process.env.SANDBOX_HELPER!,
        }),
      };
      const call = (
        path: string,
        data?: string,
        runId = "run",
        maxReadBytes = 8,
      ) => {
        const s = createAgentSandbox({
          ...options,
          adapters,
          scope: { ...scope, runId },
        });
        const action: AgentSandboxAction = {
          ...id(),
          kind: "filesystem",
          path,
          ...(data === undefined
            ? { operation: "read" as const }
            : { operation: "write" as const, data }),
        };
        return s.execute({
          grant: {
            ...grant({
              kind: "filesystem",
              id: "only",
              roots: [{ path: "/", access: "read-write" }],
              maxWriteBytes: 8,
              maxReadBytes,
            }),
            runId,
          },
          action,
        });
      };
      await call("/file", "safe");
      const dir = join(root, readdirSync(root)[0]!);
      await expect(call("/file", "excessive")).rejects.toThrow();
      await expect(call("/file", undefined, "run", 2)).rejects.toThrow();
      expect((await call("/file")).output).toEqual({ base64: "c2FmZQ==" });
      await expect(call("/file", undefined, "other")).rejects.toThrow();
      symlinkSync("file", join(dir, "linked"));
      await expect(call("/linked")).rejects.toThrow();
      await expect(call("/linked", "changed")).rejects.toThrow();
      linkSync(join(dir, "file"), join(dir, "hard"));
      await expect(call("/hard")).rejects.toThrow();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);
test.skipIf(!process.env.SANDBOX_DOCKER)(
  "Docker confines identity, network, writes, time and output",
  async () => {
    const processAdapter = createLinuxProcessAdapter({
      image,
      supervisor: "test-" + crypto.randomUUID(),
    });
    const s = createAgentSandbox({
      ...options,
      adapters: { process: processAdapter },
    });
    const call = (
      executable: string,
      args: string[],
      maxOutputBytes = 4096,
      timeoutMs = 5000,
    ) =>
      s.execute({
        grant: grant({
          kind: "process",
          id: "only",
          image,
          executables: [executable],
          arguments: [args],
          workingDirectories: ["/"],
          maxOutputBytes,
          timeoutMs,
        }),
        action: { kind: "process", ...id(), cwd: "/", args, executable },
      });
    expect((await call("/usr/bin/id", ["-u"])).output).toMatchObject({
      stdout: "65534\n",
    });
    const interfaces = await call("/bin/ls", ["/sys/class/net"]);
    expect(interfaces.output).toMatchObject({ stdout: "lo\n" });
    expect(
      (await call("/bin/cat", ["/sys/fs/cgroup/memory.max"])).output,
    ).toMatchObject({ stdout: "67108864\n" });
    await expect(call("/bin/touch", ["/file"])).rejects.toThrow();
    await expect(call("/bin/echo", ["bounded"], 2)).rejects.toThrow();
    await expect(call("/bin/sleep", ["2"], 4096, 500)).rejects.toThrow();
    await processAdapter.reap();
  },
  60000,
);
