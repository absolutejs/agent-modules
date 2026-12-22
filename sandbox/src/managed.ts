import {
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  linkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { bundle, asset, hash } from "./assets";
import { microvm, type KernelPin } from "./vm";
import {
  createLinuxWorkspaceAdapter,
  createLinuxProcessAdapter,
  docker,
  checkDocker,
  command,
  type WorkspaceQuota,
} from "./linux";
import { safePath } from "./policy";
import { builtin } from "./admission";
import type { AgentSandboxAdapter } from "./types";
import { limit } from "./binding";

export type ManagedSandboxOptions = {
  root?: string;
  supervisor?: string;
  quota?: WorkspaceQuota;
  reapMs?: number;
  maxConcurrent?: number;
} & (
  | { backend?: "docker" | "gvisor"; image?: string; kernel?: never }
  | { backend: "microvm"; kernel: KernelPin; image?: never }
);
function directory(path: string, create: boolean) {
  if (!safePath(path) || path === "/" || dirname(path) === "/")
    throw Error("Unsafe root");
  const parent = dirname(path);
  const owner = lstatSync(parent);
  if (
    realpathSync(parent) !== parent ||
    owner.uid !== process.getuid!() ||
    owner.mode & 0o022
  )
    throw Error("Unsafe parent");
  if (create)
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid!() || st.mode & 0o077)
    throw Error("Unsafe root");
}
function checkHelper(path: string, digest: string) {
  const st = lstatSync(path);
  if (
    st.uid !== process.getuid!() ||
    (st.mode & 0o7777) !== 0o700 ||
    st.nlink !== 1 ||
    hash(asset(path)) !== digest
  )
    throw Error("Invalid workspace helper");
}
async function prepare(
  options: ManagedSandboxOptions,
  fix: boolean,
  step: (s: string) => void,
) {
  step("signed-assets");
  if (process.platform !== "linux" || !process.getuid?.())
    throw Error("Requires unprivileged Linux");
  const b = bundle();
  const root = options.root ?? join(homedir(), ".absolutejs-sandbox");
  const workspace = join(root, "workspaces");
  const helper = join(root, "workspace-" + b.meta.workspace);
  step("private-directories");
  directory(root, fix);
  directory(workspace, fix);
  step("workspace-helper");
  if (fix) {
    const temp = join(root, crypto.randomUUID());
    writeFileSync(temp, b.helper, { flag: "wx", mode: 0o700 });
    try {
      linkSync(temp, helper);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      unlinkSync(temp);
    }
  }
  checkHelper(helper, b.meta.workspace);
  await command([helper, "--probe", workspace], AbortSignal.timeout(3000), 256);
  const filesystem = createLinuxWorkspaceAdapter({
    root: workspace,
    helper,
    quota: options.quota ?? {},
  });
  let image = options.image ?? b.image;
  let proc: AgentSandboxAdapter;
  let clean = async () => {};
  const backend = options.backend ?? "docker";
  if (backend === "microvm") {
    step("kvm-kernel");
    if (!options.kernel || options.image !== undefined)
      throw Error("Invalid microVM");
    image =
      "microvm:sha256:" +
      hash(Buffer.from(b.meta.tools + options.kernel.sha256));
    proc = microvm(root, options.kernel, b.tools, image);
  } else {
    if (backend !== "docker" && backend !== "gvisor")
      throw Error("Unsupported backend");
    step("docker-image-runtime");
    const runtime = backend === "gvisor" ? "runsc" : "runc";
    const adapter = createLinuxProcessAdapter({
      image,
      supervisor: options.supervisor ?? "managed-" + process.getuid!(),
      runtime,
    });
    if (fix && image === b.image) {
      try {
        await docker(["image", "inspect", image], AbortSignal.timeout(5000));
      } catch {
        await docker(
          ["image", "load"],
          AbortSignal.timeout(30000),
          131072,
          b.archive,
        );
      }
    }
    await checkDocker(image, runtime, AbortSignal.timeout(10000));
    proc = adapter;
    clean = adapter.reap;
  }
  return {
    image,
    proc,
    filesystem,
    clean,
    verify: () => {
      directory(root, false);
      directory(workspace, false);
      checkHelper(helper, b.meta.workspace);
    },
  };
}
export async function inspectSandboxHost(
  options: ManagedSandboxOptions = {},
  repair: { fix?: boolean; dryRun?: boolean } = {},
) {
  const checks: string[] = [];
  const fix = repair.fix === true && repair.dryRun !== true;
  let stage = "platform";
  const step = (s: string) => {
    checks.push(s);
    stage = s;
  };
  try {
    const { image, proc } = await prepare(options, fix, step);
    if (!options.image && !repair.dryRun) {
      step("identity-probe");
      const executable = "/usr/bin/id",
        args = ["-u"];
      const output = await proc.execute({
        signal: AbortSignal.timeout(20000),
        beforeDispatch: async () => {},
        resolveCredential: async () => {
          throw Error();
        },
        grant: {} as never,
        capability: {
          kind: "process",
          image,
          id: "probe",
          timeoutMs: 15000,
          executables: [executable],
          workingDirectories: ["/"],
          arguments: [args],
        },
        action: {
          kind: "process",
          executable,
          args,
          capabilityId: "probe",
          requestId: "probe",
          cwd: "/",
        },
      });
      if ((output as { stdout: string }).stdout !== "65534\n") throw Error();
    }
    return { ready: !repair.dryRun, checks, image, preview: !!repair.dryRun };
  } catch {
    return { ready: false, checks, blocked: stage, preview: !!repair.dryRun };
  }
}
export async function createManagedSandboxRuntime(
  options: ManagedSandboxOptions = {},
) {
  const interval = limit(options.reapMs, 30000, 300000),
    capacity = limit(options.maxConcurrent, 2, 16);
  if (interval < 1000) throw Error("Invalid sweep interval");
  const { proc, filesystem, verify, clean, image } = await prepare(
    options,
    false,
    () => {},
  );
  const controller = new AbortController();
  let healthy = false,
    pending: Promise<void> | undefined;
  const active = new Set<Promise<unknown>>();
  const reap = () =>
    (pending ??= clean()
      .then(
        () => {
          healthy = true;
        },
        () => {
          healthy = false;
          throw Error("Sandbox cleanup failed");
        },
      )
      .finally(() => {
        pending = undefined;
      }));
  await reap();
  const timer = setInterval(() => void reap().catch(() => {}), interval);
  timer.unref();
  function guard(adapter: AgentSandboxAdapter) {
    return builtin({
      async execute(input) {
        if (controller.signal.aborted || !healthy || active.size >= capacity)
          throw Error("Supervisor unavailable");
        const signal = AbortSignal.any([controller.signal, input.signal]);
        const task = Promise.resolve().then(() => {
          signal.throwIfAborted();
          verify();
          return adapter.execute({
            ...input,
            signal,
            beforeDispatch: async () => {
              await input.beforeDispatch();
              signal.throwIfAborted();
              if (!healthy) throw Error("Supervisor unavailable");
              verify();
            },
          });
        });
        active.add(task);
        try {
          return await task;
        } finally {
          active.delete(task);
        }
      },
    });
  }
  return {
    image,
    adapters: { filesystem: guard(filesystem), process: guard(proc) },
    reap,
    status: () => ({
      healthy: healthy && !controller.signal.aborted,
      active: active.size,
    }),
    async close() {
      clearInterval(timer);
      controller.abort();
      await Promise.allSettled([...active]);
      await reap();
    },
  };
}
