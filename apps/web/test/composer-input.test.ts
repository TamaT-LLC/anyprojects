import { afterEach, expect, it, vi } from "vitest";
import { prefersNewlineOnEnter, shouldSubmitOnComposerEnter } from "../src/composer-input.js";

afterEach(() => vi.unstubAllGlobals());

const enter = {
  key: "Enter",
  keyCode: 13,
  isComposing: false,
  repeat: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
};

it("window や matchMedia のない環境では Enter で送信する", () => {
  expect(shouldSubmitOnComposerEnter(enter)).toBe(true);
  vi.stubGlobal("window", {});
  expect(shouldSubmitOnComposerEnter(enter)).toBe(true);
});

it("タッチ対応のノート PC やタッチ非対応の hover: none では改行を優先しない", () => {
  vi.stubGlobal("navigator", { maxTouchPoints: 10 });
  vi.stubGlobal("window", {
    matchMedia: (q: string) => ({ matches: ["(hover: hover)", "(pointer: fine)"].includes(q) }),
  });
  expect(prefersNewlineOnEnter()).toBe(false);
  vi.stubGlobal("navigator", { maxTouchPoints: 0 });
  vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: q === "(hover: none)" }) });
  expect(prefersNewlineOnEnter()).toBe(false);
});

it("修飾キーで明示送信しても変換中やリピートなどの除外条件を優先する", () => {
  for (const chord of [{ ctrlKey: true }, { metaKey: true }]) {
    expect(shouldSubmitOnComposerEnter({ ...enter, ...chord }, true)).toBe(false);
    for (const exclude of [
      { key: "a" },
      { isComposing: true },
      { keyCode: 229 },
      { altKey: true },
      { shiftKey: true },
      { repeat: true },
    ]) {
      expect(shouldSubmitOnComposerEnter({ ...enter, ...chord, ...exclude })).toBe(false);
    }
  }
});
