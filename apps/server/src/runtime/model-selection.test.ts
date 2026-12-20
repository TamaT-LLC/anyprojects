import { expect, it, vi } from "vitest";
import { applyInitialSessionConfig } from "./session-manager.js";

it.each([
  [null, "gemini", "gemini"],
  [null, null, null],
  ["explicit", "gemini", "explicit"],
] as const)(
  "実行時の指定 %s と未選択時の候補 %s を適用する",
  async (desired, fallback, expected) => {
    const client = {
      resolveFallbackModelIfUnselected: vi.fn(() => fallback),
      setModelAndEffort: vi.fn(async () => ({ applied: true, requiresRespawn: false })),
    };
    expect(await applyInitialSessionConfig(client, "runtime", desired, null, 500)).toEqual({
      model: expected,
      effort: null,
    });
    if (expected)
      expect(client.setModelAndEffort).toHaveBeenCalledWith({
        model: expected,
        effort: null,
        timeoutMs: 500,
      });
    else expect(client.setModelAndEffort).not.toHaveBeenCalled();
    if (desired) expect(client.resolveFallbackModelIfUnselected).not.toHaveBeenCalled();
  },
);
