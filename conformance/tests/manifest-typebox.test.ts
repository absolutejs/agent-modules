import { expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest";

/* @absolutejs/manifest 0.10 validates with typebox 1.x, which recognises its
 * schemas by a marker. A schema built with @sinclair/typebox has the same JSON
 * without it: its defaults are silently skipped and its tools are refused when
 * called. */
test("settings are a typebox 1.x schema", () => {
  expect(Type.IsObject(manifest.settings)).toBe(true);
});

test("every tool input is a typebox 1.x schema", () => {
  const tools = Object.entries(manifest.tools ?? {});
  expect(tools.length).toBeGreaterThan(0);
  for (const [name, tool] of tools) {
    expect({
      name,
      typebox: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
    }).toEqual({ name, typebox: true });
  }
});
