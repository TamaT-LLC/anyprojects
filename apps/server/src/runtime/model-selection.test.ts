import { AcpSessionClient } from "@anyprojects/acp-adapters";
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
      automaticDefault: desired === null ? fallback : null,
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

it("Antigravity の None を自動選択で置き換えた場合に適用済みモデルを既定として返す", async () => {
  const client = new AcpSessionClient({
    engine: "antigravity",
    cwd: process.cwd(),
    onEvent: () => {},
  });
  const sendRequest = vi
    .fn()
    .mockResolvedValueOnce({
      sessionId: "s",
      configOptions: [{ id: "model", currentValue: "None", options: [{ value: "gemini" }] }],
    })
    .mockResolvedValue({});
  Object.assign(client, { start: () => {}, sendRequest });
  await client.newSession();
  expect(client.getModelOptions().currentModel).toBe("None");
  const applied = await applyInitialSessionConfig(client, "runtime", null, null, 500);
  expect(applied.automaticDefault).toBe("gemini");
});
