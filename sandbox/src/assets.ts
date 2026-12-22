import { verify, createHash } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
const key = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAD0LPZFcowep7dg+ksQ7jCWjKLMvAMROz1+W0J9QVfps=
-----END PUBLIC KEY-----`;
export const hash = (b: Uint8Array) =>
  createHash("sha256").update(b).digest("hex");
export function asset(path: string, limit = 2097152) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > limit) throw Error("Invalid runtime file");
  return readFileSync(path);
}
export function bundle(
  arch: string = process.arch,
  base = join(import.meta.dir, "../runtime"),
) {
  if (arch !== "x64" && arch !== "arm64")
    throw Error("Unsupported architecture");
  const read = (s: string) => asset(join(base, arch + s));
  const data = read(".manifest");
  if (!verify(null, data, key, read(".sig")))
    throw Error("Invalid runtime signature");
  const meta = JSON.parse(data.toString());
  const helper = read("-workspace"),
    tools = read("-tools"),
    archive = read(".tar");
  if (
    meta.arch !== arch ||
    meta.version !== "0.4.0" ||
    meta.workspace !== hash(helper) ||
    meta.tools !== hash(tools) ||
    meta.archive !== hash(archive) ||
    !/^sha256:[a-f0-9]{64}$/.test(meta.image)
  )
    throw Error("Invalid runtime assets");
  return { helper, tools, archive, image: meta.image as string, meta };
}
