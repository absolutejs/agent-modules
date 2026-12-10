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

test("product block props and event schemas are typebox 1.x schemas", () => {
  const blocks = manifest.product?.blocks ?? [];
  const events = manifest.product?.events ?? [];
  expect(blocks.length).toBeGreaterThan(0);
  expect(events.length).toBeGreaterThan(0);
  for (const block of blocks) {
    expect({ id: block.id, typebox: Type.IsObject(block.props) }).toEqual({
      id: block.id,
      typebox: true,
    });
  }
  for (const event of events) {
    expect({ id: event.id, typebox: Type.IsObject(event.schema) }).toEqual({
      id: event.id,
      typebox: true,
    });
  }
});
