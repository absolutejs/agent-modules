import {
  accessSync,
  constants,
  openSync,
  unlinkSync,
  closeSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { builtin } from "./admission";
import { command } from "./linux";
import { asset, hash } from "./assets";
import { authorizeAgentSandboxAction, safePath } from "./policy";
import { limit } from "./binding";
export type KernelPin = { path: string; sha256: string };
export function kernelBytes(pin: KernelPin) {
  if (
    process.arch !== "x64" ||
    !pin ||
    !safePath(pin.path) ||
    !/^([a-f0-9]{64})$/.test(pin.sha256)
  )
    throw Error("Missing kernel pin");
  accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
  accessSync("/usr/bin/qemu-system-x86_64", constants.X_OK);
  const bytes = asset(pin.path, 67108864);
  if (hash(bytes) !== pin.sha256) throw Error("Kernel pin mismatch");
  return bytes;
}
// Linux newc initramfs with no disks, network or shared filesystem.
function initrd(init: Buffer, request: Buffer) {
  const parts: Buffer[] = [];
  let ino = 0;
  function add(
    name: string,
    mode: number,
    data = Buffer.alloc(0) as Buffer,
    major = 0,
    minor = 0,
  ) {
    const header =
      "070701" +
      [
        ++ino,
        mode,
        0,
        0,
        1,
        0,
        data.length,
        0,
        0,
        major,
        minor,
        name.length + 1,
        0,
      ]
        .map((n) => n.toString(16).padStart(8, "0"))
        .join("") +
      name +
      "\0";
    parts.push(
      Buffer.from(header),
      Buffer.alloc(-header.length & 3),
      data,
      Buffer.alloc(-data.length & 3),
    );
  }
  add("dev", 0o40755);
  add("dev/console", 0o20600, Buffer.alloc(0), 5, 1);
  add("init", 0o100755, init);
  add("request", 0o100400, request);
  add("TRAILER!!!", 0);
  return Buffer.concat(parts);
}
export function microvm(
  root: string,
  pin: KernelPin,
  tools: Buffer,
  image: string,
) {
  const kernel = kernelBytes(pin);
  return builtin({
    async execute({ action: a, capability: c, signal, beforeDispatch }) {
      if (
        c.kind !== "process" ||
        a.kind !== "process" ||
        c.image !== image ||
        a.cwd !== "/" ||
        a.args.length !== 1 ||
        !["/usr/bin/id", "/usr/bin/text-stats"].includes(a.executable)
      )
        throw Error("Unsupported VM action");
      authorizeAgentSandboxAction(c, a);
      const max = limit(c.maxOutputBytes, 65536, 1048576),
        timeout = limit(c.timeoutMs, 5000, 60000);
      const files: number[] = [];
      function anonymous(data: Buffer) {
        const path = join(root, crypto.randomUUID());
        const fd = openSync(path, "wx+", 0o600);
        files.push(fd);
        unlinkSync(path);
        writeFileSync(fd, data);
        return "/proc/" + process.pid + "/fd/" + fd;
      }
      try {
        const args = [
          "/usr/bin/setpriv",
          "--pdeathsig",
          "KILL",
          "--no-new-privs",
          "/usr/bin/prlimit",
          "--cpu=65",
          "--as=1073741824",
          "--core=0",
          "--nofile=64",
          "--",
          "/usr/bin/qemu-system-x86_64",
          "-no-user-config",
          "-nodefaults",
          "-no-reboot",
          "-machine",
          "microvm,accel=kvm,isa-serial=on",
          "-cpu",
          "host",
          "-m",
          "192M",
          "-smp",
          "1",
          "-display",
          "none",
          "-nic",
          "none",
          "-monitor",
          "none",
          "-serial",
          "stdio",
          "-sandbox",
          "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
          "-kernel",
          anonymous(kernel),
          "-initrd",
          anonymous(
            initrd(tools, Buffer.from(a.executable + "\0" + a.args[0] + "\0")),
          ),
          "-append",
          "console=ttyS0,115200 quiet loglevel=0 panic=-1 reboot=t rdinit=/init",
        ];
        await beforeDispatch();
        const { stdout } = await command(
          args,
          AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
          8192,
        );
        const match = /\nABS-BEGIN\n([^\r\n]+\n)ABS-END\n/.exec(
          stdout.toString(),
        );
        if (!match?.[1] || Buffer.byteLength(match[1]) > max)
          throw Error("Invalid guest response");
        return { stdout: match[1], stderr: "", exitCode: 0 };
      } finally {
        for (const fd of files) closeSync(fd);
      }
    },
  });
}
