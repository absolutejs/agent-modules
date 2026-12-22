import type { AgentSandboxAdapter } from "./types";
const adapters = new WeakSet<AgentSandboxAdapter>();
export function builtin<T extends AgentSandboxAdapter>(adapter: T): T {
  if (!adapter.syntheticOnly) adapters.add(adapter);
  return Object.freeze(adapter);
}
export const known = (adapter: AgentSandboxAdapter) => adapters.has(adapter);
