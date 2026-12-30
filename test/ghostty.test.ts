import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseGhosttyWindows,
  planGhosttySplit,
  stripTerminalCodes,
} from "../pi-extension/subagents/ghostty.ts";

describe("ghostty backend", () => {
  it("lists each window object once", () => {
    const xml = "node /com/mitchellh/ghostty {\n  node /com/mitchellh/ghostty/window {\n    node /com/mitchellh/ghostty/window/4 {\n    node /com/mitchellh/ghostty/window/12 {\n";
    assert.deepEqual(parseGhosttyWindows(xml), [
      "/com/mitchellh/ghostty/window/4",
      "/com/mitchellh/ghostty/window/12",
    ]);
  });

  it("starts a column on the right, then stacks on the tallest pane", () => {
    assert.deepEqual(planGhosttySplit([], false), { direction: "right" });
    assert.deepEqual(planGhosttySplit([], true), { direction: "down" });
    const panes = [
      { surface: "a", size: { rows: 34, cols: 72 } },
      { surface: "b", size: { rows: 17, cols: 72 } },
    ];
    assert.deepEqual(planGhosttySplit(panes, false), { direction: "down", from: "a" });
  });

  it("strips terminal codes but keeps the exit sentinel", () => {
    const raw = "\x1b]2;title\x07\x1b[?2004l\x1b[31m__SUBAGENT_DONE_3__\x1b[0m\r\n";
    assert.equal(stripTerminalCodes(raw), "__SUBAGENT_DONE_3__\n");
  });
});
