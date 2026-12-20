import { expect, it, vi } from "vitest";
import { AcpSessionClient, type AcpSessionEvent } from "./session-client.js";

function session(
  config: Record<string, unknown>,
  engine: "antigravity" | "codex" | "claude" = "antigravity",
) {
  const events: AcpSessionEvent[] = [];
  const client = new AcpSessionClient({
    engine,
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
  });
  const sendRequest = vi
    .fn()
    .mockResolvedValueOnce({ sessionId: "s", ...config })
    .mockResolvedValue({});
  Object.assign(client, { start: () => {}, sendRequest });
  return { client, events, sendRequest };
}

it.each(["None", null, " NULL ", ""])(
  "未選択の %s を先頭の有効なモデルに切り替える",
  async (currentValue) => {
    const { client, sendRequest } = session({
      configOptions: [
        { id: "model", currentValue, options: [{ value: "none" }, { value: "gemini" }] },
      ],
    });
    await client.newSession();
    const model = client.resolveFallbackModelIfUnselected();
    expect(model).toBe("gemini");
    await client.setModelAndEffort({ model, effort: null });
    expect(sendRequest).toHaveBeenCalledWith(
      "session/set_config_option",
      { sessionId: "s", configId: "model", value: "gemini" },
      expect.anything(),
    );
    expect(client.resolveFallbackModelIfUnselected()).toBeNull();
  },
);

it.each([
  [{ configOptions: [{ id: "model", currentValue: "chosen", defaultValue: "other" }] }, null],
  [{ models: { currentModelId: "chosen", defaultModelId: "other" } }, null],
  [
    { configOptions: [{ id: "model", defaultValue: "default", options: [{ value: "first" }] }] },
    "default",
  ],
  [{ models: { defaultModelId: "None", availableModels: [{ modelId: "first" }] } }, "first"],
  [{ models: { defaultModelId: "default", availableModels: [{ modelId: "first" }] } }, "default"],
] as const)("既存の選択と既定モデルの優先順位を守る %j", async (config, expected) => {
  const { client } = session(config);
  await client.newSession();
  expect(client.resolveFallbackModelIfUnselected()).toBe(expected);
});

const usageMetadata = {
  promptTokenCount: 10,
  candidatesTokenCount: 4,
  cachedContentTokenCount: 3,
  thoughtsTokenCount: 2,
  totalTokenCount: 16,
};
it.each([{}, { usageMetadata }, { _meta: { usage: usageMetadata } }, { _meta: { usageMetadata } }])(
  "通知と応答の累積値を重複計上しない %j",
  async (result) => {
    const { client, sendRequest, events } = session({});
    await client.newSession();
    sendRequest.mockImplementationOnce(async () => {
      for (const totalTokenCount of [5, 16])
        client["handleSessionUpdate"]({
          sessionId: "s",
          update: {
            sessionUpdate: "usage_update",
            _meta: { usageMetadata: { ...usageMetadata, totalTokenCount } },
          },
        });
      return result;
    });
    await client.prompt({ prompt: "test" });
    await client.prompt({ prompt: "next" });
    expect(
      events.flatMap((event) => (event.type === "TurnEnded" ? (event.turnUsage ?? []) : [])),
    ).toEqual([
      { model: null, inputTokens: 10, outputTokens: 6, cachedTokens: 3, totalTokens: 16 },
    ]);
  },
);
it.each([
  { usageMetadata },
  { _meta: { usage: usageMetadata } },
  { tokenUsage: { inputTokens: 10, outputTokens: 6 } },
  { usage: { input_tokens: 10, output_tokens: 6 } },
])("応答だけの使用量を取得する %j", async (result) => {
  const { client, sendRequest, events } = session({});
  await client.newSession();
  sendRequest.mockResolvedValueOnce(result);
  await client.prompt({ prompt: "test" });
  expect(events.at(-1)).toMatchObject({
    type: "TurnEnded",
    turnUsage: [{ inputTokens: 10, outputTokens: 6, totalTokens: 16 }],
  });
});

it("再開時にグループの ID をモデルと誤認しない", async () => {
  const { client } = session({
    configOptions: [
      {
        id: "model",
        currentValue: "none",
        options: [{ id: "group", options: [{ value: "gemini" }] }],
      },
    ],
  });
  await client.loadSession({ sessionId: "s" });
  expect(client.resolveFallbackModelIfUnselected()).toBe("gemini");
});

it.each(["claude", "codex"] as const)(
  "%s は現在のモデルが欠けても CLI の既定設定を保つ",
  async (engine) => {
    const { client } = session(
      {
        models: { defaultModelId: "other" },
        configOptions: [{ id: "model", options: [{ value: "first" }] }],
      },
      engine,
    );
    await client.newSession();
    expect(client.resolveFallbackModelIfUnselected()).toBeNull();
  },
);
