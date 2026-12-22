import { test, expect } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  cpSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { bundle, hash } from "../src/assets";
import {
  createManagedSandboxRuntime,
  inspectSandboxHost,
  type ManagedSandboxOptions,
} from "../src";
test("verify both architectures, native sources and reject tampering", () => {
  const base = join(import.meta.dir, "../runtime");
  const dir = mkdtempSync("/tmp/abs-bundle-");
  try {
    for (const arch of ["arm64", "x64"]) {
      const { meta } = bundle(arch);
      for (const name of ["tools", "workspace"])
        expect(meta[name + "Source"]).toBe(
          hash(readFileSync(join(base, "../native/" + name + ".c"))),
        );
    }
    for (const file of [
      "x64.sig",
      "x64.tar",
      "x64.manifest",
      "x64-tools",
      "x64-workspace",
    ]) {
      cpSync(base, dir, { recursive: true });
      writeFileSync(join(dir, file), "changed");
      expect(() => bundle("x64", dir)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
const kernel = process.env.SANDBOX_KERNEL;
test.skipIf(!process.env.SANDBOX_MANAGED && !kernel)(
  "managed " +
    (kernel ? "KVM" : "Docker") +
    " lifecycle, identity, quota races and shutdown",
  async () => {
    const parent = mkdtempSync("/tmp/abs-runtime-");
    const root = join(parent, "state");
    const options: ManagedSandboxOptions = {
      root,
      supervisor: "test-" + crypto.randomUUID(),
      quota: { tenantBytes: 6, runBytes: 5, runEntries: 4 },
      ...(kernel
        ? {
            backend: "microvm",
            kernel: { path: kernel, sha256: hash(readFileSync(kernel)) },
          }
        : { backend: "docker" }),
    };
    try {
      expect(
        (await inspectSandboxHost(options, { fix: true, dryRun: true })).ready,
      ).toBe(false);
      expect(existsSync(root)).toBe(false);
      const check = await inspectSandboxHost(options, { fix: true });
      console.log(check);
      expect(check.ready).toBe(true);
      if (kernel)
        expect(
          (
            await inspectSandboxHost({
              root,
              backend: "microvm",
              kernel: { path: kernel, sha256: "0".repeat(64) },
            })
          ).ready,
        ).toBe(false);
      const rt = await createManagedSandboxRuntime(options);
      const input = {
        grant: { actor: { tenantId: "one" }, runId: "r" } as never,
        signal: AbortSignal.timeout(60000),
        beforeDispatch: async () => {},
        resolveCredential: async () => "",
      };
      const call = (
        path: string,
        data: string,
        runId = "r",
        tenantId = "one",
      ) =>
        rt.adapters.filesystem.execute({
          ...input,
          grant: { actor: { tenantId }, runId } as never,
          capability: {
            kind: "filesystem",
            id: "cap",
            roots: [{ path: "/", access: "read-write" }],
          },
          action: {
            requestId: "a",
            capabilityId: "cap",
            kind: "filesystem",
            operation: "write",
            path,
            data,
          },
        });
      try {
        const executable = "/usr/bin/text-stats",
          args = ["two words"];
        const result = await rt.adapters.process.execute({
          ...input,
          capability: {
            kind: "process",
            id: "cap",
            image: rt.image,
            executables: [executable],
            arguments: [args],
            workingDirectories: ["/"],
            timeoutMs: 15000,
          },
          action: {
            requestId: "a",
            capabilityId: "cap",
            kind: "process",
            cwd: "/",
            executable,
            args,
          },
        });
        expect(result).toEqual({
          stdout: '{"bytes":9,"words":2}\n',
          stderr: "",
          exitCode: 0,
        });
        const results = await Promise.allSettled([
          call("/d/a", "1234"),
          call("/d/b", "1234"),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const file = results[0]!.status === "fulfilled" ? "/d/a" : "/d/b";
        await call(file, "12345");
        await expect(call("/c", "1")).rejects.toThrow();
        await expect(call("/c", "12", "other")).rejects.toThrow();
        await call("/c", "1", "other");
        await call("/c", "12345", "other", "another");
        await call(file, "1");
        await expect(call("/too/many/nested/dirs", "1")).rejects.toThrow();
        await rt.reap();
        const bin = join(
          root,
          readdirSync(root).find((s) => s.startsWith("workspace-"))!,
        );
        writeFileSync(bin, "broken");
        await expect(call(file, "1")).rejects.toThrow();
      } finally {
        await rt.close();
      }
      await expect(call("/c", "1")).rejects.toThrow();
      expect(rt.status().healthy).toBe(false);
      symlinkSync(root, join(parent, "link"));
      expect(
        (
          await inspectSandboxHost(
            { root: join(parent, "link") },
            { fix: true },
          )
        ).ready,
      ).toBe(false);
    } finally {
      rmSync(parent, { recursive: true });
    }
  },
  90000,
);

test.skipIf(!process.env.SANDBOX_MANAGED)(
  "supervision reaps only expired owned containers and never downgrades absent runsc",
  async () => {
    const parent = mkdtempSync("/tmp/abs-recovery-");
    const supervisor = "test-" + crypto.randomUUID();
    const root = join(parent, "state");
    const label = "io.absolutejs.sandbox";
    const docker = (...args: string[]) =>
      Bun.spawnSync([
        "/usr/bin/docker",
        "--host=unix:///var/run/docker.sock",
        ...args,
      ]);
    const ids: string[] = [];
    try {
      const result = await inspectSandboxHost(
        { root, supervisor },
        { fix: true },
      );
      expect(result.ready).toBe(true);
      if (
        !docker("info", "--format", "{{json .Runtimes}}")
          .stdout.toString()
          .includes('"runsc"')
      ) {
        expect(
          (await inspectSandboxHost({ root, backend: "gvisor" })).ready,
        ).toBe(false);
      }
      function fixture(owner: string, until: number) {
        const create = docker(
          "create",
          "--network=none",
          "--pull=never",
          "--label",
          label + "=" + owner,
          "--label",
          label + ".expires=" + until,
          result.image!,
        );
        expect(create.exitCode).toBe(0);
        const id = create.stdout.toString().trim();
        ids.push(id);
        return id;
      }
      const expired = fixture(supervisor, 1),
        foreign = fixture("x" + supervisor, 1),
        live = fixture(supervisor, Date.now() + 60000);
      const rt = await createManagedSandboxRuntime({
        root,
        supervisor,
        reapMs: 1000,
      });
      try {
        expect(docker("inspect", expired).exitCode).not.toBe(0);
        const late = fixture(supervisor, 1);
        for (let i = 0; i < 24 && docker("inspect", late).exitCode === 0; i++)
          await Bun.sleep(250);
        expect(docker("inspect", late).exitCode).not.toBe(0);
        for (const id of [foreign, live])
          expect(docker("inspect", id).exitCode).toBe(0);
      } finally {
        await rt.close();
      }
    } finally {
      for (const id of ids) docker("rm", "-f", id);
      rmSync(parent, { recursive: true });
    }
  },
  60000,
);
