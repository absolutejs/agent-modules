import { builtin } from "./admission";
import type { AgentSandboxAdapter } from "./types";
import { authorizeAgentSandboxAction, safePath } from "./policy";
import { limit, digest, valid } from "./binding";
const failure = () => Error("Isolated operation failed");
function linux() {
  if (process.platform !== "linux") throw failure();
}
export async function command(
  cmd: string[],
  signal: AbortSignal,
  ceiling: number,
  input?: Uint8Array,
) {
  signal.throwIfAborted();
  const p = Bun.spawn(cmd, {
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/nonexistent",
      DOCKER_CONFIG: "/nonexistent",
    },
    cwd: "/",
    stdin: input?.length ? input : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const abort = () => {
    if (p.exitCode === null) p.kill(9);
  };
  signal.addEventListener("abort", abort, { once: true });
  let left = ceiling;
  async function drain(stream: ReadableStream<Uint8Array>) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) {
      left -= chunk.length;
      if (left < 0) throw failure();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  try {
    const [stdout, stderr, code] = await Promise.all([
      drain(p.stdout),
      drain(p.stderr),
      p.exited,
    ]);
    signal.throwIfAborted();
    if (code !== 0) throw failure();
    return { stdout, stderr };
  } finally {
    signal.removeEventListener("abort", abort);
    abort();
    await p.exited;
  }
}

export type WorkspaceQuota = {
  tenantBytes?: number;
  tenantEntries?: number;
  runBytes?: number;
  runEntries?: number;
};
export function createLinuxWorkspaceAdapter({
  root,
  helper,
  quota,
}: {
  root: string;
  helper: string;
  quota?: WorkspaceQuota;
}): AgentSandboxAdapter {
  linux();
  if (
    !safePath(root) ||
    root === "/" ||
    !safePath(helper) ||
    helper.startsWith(root + "/")
  )
    throw failure();
  const limits = quota
    ? [
        limit(quota.tenantEntries, 4096, 65536),
        limit(quota.tenantBytes, 67108864, 1073741824),
        limit(quota.runEntries, 1024, 65536),
        limit(quota.runBytes, 16777216, 1073741824),
      ].map(String)
    : [];
  return builtin({
    async execute({ action: a, grant, capability: c, beforeDispatch, signal }) {
      if (a.kind !== "filesystem" || c.kind !== "filesystem") throw failure();
      authorizeAgentSandboxAction(c, a);
      const max = limit(
        a.operation === "read" ? c.maxReadBytes : c.maxWriteBytes,
        1048576,
      );
      const scope = digest([grant.actor.tenantId, grant.runId]).slice(7);
      const data = a.data === undefined ? undefined : Buffer.from(a.data);
      await beforeDispatch();
      const { stdout } = await command(
        [
          helper,
          root,
          scope,
          a.operation,
          a.path.slice(1),
          String(max),
          ...(quota ? [digest(grant.actor.tenantId).slice(7), ...limits] : []),
        ],
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        max,
        data,
      );
      return a.operation === "read"
        ? { base64: stdout.toString("base64") }
        : { written: data!.length };
    },
  });
}
const binary = "/usr/bin/docker";
export const docker = (
  args: string[],
  signal: AbortSignal,
  bytes = 131072,
  input?: Uint8Array,
) =>
  command(
    [binary, "--host=unix:///var/run/docker.sock", ...args],
    signal,
    bytes,
    input,
  );
const meta = async (args: string[], signal: AbortSignal) =>
  JSON.parse((await docker(args, signal)).stdout.toString());
const label = "io.absolutejs.sandbox";
export function createLinuxProcessAdapter({
  image,
  supervisor,
  memoryMiB = 64,
  pids = 16,
  cpuMillis = 250,
  runtime = "runc",
}: {
  image: string;
  supervisor: string;
  memoryMiB?: number;
  pids?: number;
  cpuMillis?: number;
  runtime?: "runc" | "runsc";
}): AgentSandboxAdapter & { reap(): Promise<void> } {
  linux();
  if (
    !(runtime === "runc" || runtime === "runsc") ||
    !/^(?:[a-z0-9][a-z0-9./_-]*@)?sha256:[a-f0-9]{64}$/.test(image) ||
    !valid(supervisor) ||
    !/^[a-z0-9-]{1,48}$/.test(supervisor)
  )
    throw failure();
  limit(memoryMiB, 64, 512);
  limit(pids, 16, 64);
  limit(cpuMillis, 250, 1000);
  if (memoryMiB < 16 || cpuMillis < 10) throw failure();
  const owner = label + "=" + supervisor;
  const remove = async (id: string) => {
    await docker(["rm", "-f", id], AbortSignal.timeout(10000));
  };
  return builtin({
    async reap() {
      const signal = AbortSignal.timeout(15000);
      const ids = (
        await docker(
          ["ps", "-aq", "--no-trunc", "--filter", "label=" + owner],
          signal,
        )
      ).stdout
        .toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      for (const id of ids) {
        if (!/^[a-f0-9]{64}$/.test(id)) throw failure();
        const labels = await meta(
          ["inspect", "--format", "{{json .Config.Labels}}", id],
          signal,
        );
        if (
          labels[label] === supervisor &&
          Number(labels[label + ".expires"]) < Date.now()
        )
          await remove(id);
      }
    },
    async execute({ capability: c, action: a, signal, beforeDispatch }) {
      if (a.kind !== "process" || c.kind !== "process" || c.image !== image)
        throw failure();
      authorizeAgentSandboxAction(c, a);
      const timeout = limit(c.timeoutMs, 5000, 60000),
        max = limit(c.maxOutputBytes, 65536, 1048576);
      await checkDocker(image, runtime, signal);
      const name = "abs-sandbox-" + crypto.randomUUID();
      const memory = memoryMiB + "m";
      const args = [
        "create",
        "--name",
        name,
        "--pull=never",
        "--runtime=" + runtime,
        "--label",
        owner,
        "--label",
        label + ".expires=" + (Date.now() + timeout + 30000),
        "--network=none",
        "--ipc=none",
        "--user=65534:65534",
        "--read-only",
        "--no-healthcheck",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=" + pids,
        "--cpus=" + cpuMillis / 1000,
        "--memory=" + memory,
        "--memory-swap=" + memory,
        "--ulimit=nofile=64:64",
        "--ulimit=core=0",
        "--log-driver=none",
        "--workdir",
        a.cwd,
        "--entrypoint=/usr/bin/timeout",
        image,
        "-s",
        "KILL",
        String(Math.ceil(timeout / 1000)),
        a.executable,
        ...a.args,
      ];
      await beforeDispatch();
      const id = (await docker(args, signal)).stdout.toString().trim();
      if (!/^[a-f0-9]{64}$/.test(id)) throw failure();
      try {
        await beforeDispatch();
        const { stdout, stderr } = await docker(
          ["start", "-a", id],
          AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
          max,
        );
        const state = await meta(
          ["inspect", "--format", "{{json .State}}", id],
          signal,
        );
        if (
          state.Running ||
          state.OOMKilled ||
          state.ExitCode !== 0 ||
          state.Status !== "exited"
        )
          throw failure();
        return {
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          exitCode: 0,
        };
      } finally {
        await remove(id);
      }
    },
  });
}

export async function checkDocker(
  image: string,
  runtime: string,
  signal: AbortSignal,
) {
  const info = await meta(["info", "--format", "{{json .}}"], signal);
  if (
    !Object.hasOwn(info.Runtimes ?? {}, runtime) ||
    info.OSType !== "linux" ||
    info.CgroupVersion !== "2" ||
    !info.CpuCfsQuota ||
    !info.MemoryLimit ||
    !info.SwapLimit ||
    !info.PidsLimit ||
    !info.SecurityOptions.some((x: string) => x.startsWith("name=seccomp"))
  )
    throw failure();
  const details = await meta(
    ["image", "inspect", "--format", "{{json .}}", image],
    signal,
  );
  if (
    details.Os !== "linux" ||
    details.Architecture !==
      (process.arch === "x64" ? "amd64" : process.arch) ||
    (image.startsWith("sha256:") && details.Id !== image) ||
    Object.keys(details.Config.Volumes ?? {}).length ||
    details.Config.Env?.some((v: string) => !v.startsWith("PATH="))
  )
    throw failure();
}
