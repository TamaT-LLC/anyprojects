import { describe, expect, it, vi } from "vitest";
import { isClientFrameAllowedForAuthContext } from "./remote.js";
import {
  carryCompatibleSurfaceValues,
  createSurfaceReceiver,
  formatSurfaceSubmissionPrompt,
  isSurfaceId,
  isSurfaceValues,
  normalizeSurfaceFields,
  SURFACE_MESSAGE_MAX_BYTES,
  SURFACE_MESSAGES_PER_SECOND,
  SURFACE_VALUES_MAX_BYTES,
} from "./surface.js";
import { htmlToolDisplay } from "./tool-display.js";

const fields = (properties: object) => JSON.stringify({ type: "object", properties });
describe("操作画面の契約", () => {
  it("ID、機密フラグ、UTF-8 バイト数とフィールド数を制限する", () => {
    expect(isSurfaceId("-0a_A.:")).toBe(true);
    for (const id of ["", "a b", "a/", "a".repeat(129), 1, null])
      expect(isSurfaceId(id)).toBe(false);
    for (const flag of [
      { secret: true },
      { is_secret: true },
      { isSecret: true },
      { format: "password" },
      { _meta: { codex: { isSecret: true } } },
    ]) {
      expect(() => normalizeSurfaceFields(fields({ x: { type: "string", ...flag } }))).toThrow();
    }
    expect(() =>
      normalizeSurfaceFields(fields({ x: { type: "string", title: "日".repeat(22000) } })),
    ).toThrow();
    expect(() =>
      normalizeSurfaceFields(
        fields(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [i, { type: "boolean" }]))),
      ),
    ).toThrow();
  });
  it("型・制約が互換の値と有効な既定値だけを引き継ぐ", () => {
    const old = normalizeSurfaceFields(
      fields({
        a: { type: "string" },
        b: { type: "string" },
        c: { type: "number" },
        d: { type: "integer" },
        e: { type: "array", items: { type: "string", enum: ["y"] } },
        f: { type: "string" },
        g: { type: "string" },
        h: { type: "boolean" },
      }),
    );
    const schema = normalizeSurfaceFields(
      fields({
        a: { type: "string", enum: ["a"] },
        b: { type: "string", oneOf: [{ const: "b", title: "B" }] },
        c: { type: "number", minimum: 2, default: 3 },
        d: { type: "number", maximum: 4 },
        e: { type: "array", items: { type: "string", enum: ["x"] } },
        f: { type: "string", pattern: "^z" },
        g: { type: "string", format: "email" },
        h: { type: "boolean", title: "同意" },
        i: { type: "integer", default: 0 },
      }),
    );
    const values = carryCompatibleSurfaceValues(old, schema, {
      a: "A",
      b: "B",
      c: 1,
      d: 3,
      e: ["y"],
      f: "y",
      g: "foo",
      h: false,
    });
    expect(values).toEqual({ c: 3, h: false, i: 0 });
    const prompt = formatSurfaceSubmissionPrompt({
      title: "確認",
      surfaceId: "id",
      revision: 3,
      schema,
      values,
    });
    expect(prompt).toContain("同意");
    expect(prompt).toBe(
      formatSurfaceSubmissionPrompt({
        title: "確認",
        surfaceId: "id",
        revision: 3,
        schema,
        values: { i: 0, c: 3, h: false },
      }),
    );
  });
  it("最長の state が 64 KiB に収まる入力だけを保存・復元・版引き継ぎできる", () => {
    const token = crypto.randomUUID();
    const values = { x: `日${"a".repeat(SURFACE_VALUES_MAX_BYTES - 11)}` };
    const over = { x: `${values.x}!` };
    const state = {
      v: 1,
      token,
      seq: Number.MAX_SAFE_INTEGER,
      type: "state",
      values,
      readOnly: false,
    };
    expect(new TextEncoder().encode(JSON.stringify(state))).toHaveLength(SURFACE_MESSAGE_MAX_BYTES);
    const draft = { v: 1, token, seq: 1, type: "draft", values: over };
    expect(new TextEncoder().encode(JSON.stringify(draft)).length).toBeLessThan(
      SURFACE_MESSAGE_MAX_BYTES,
    );
    const invalid = vi.fn();
    const accept = createSurfaceReceiver(token, invalid);
    expect(accept(draft, 0)).toBeNull();
    expect(invalid).toHaveBeenCalledOnce();
    expect(accept({ ...draft, seq: 2, values }, 1)).not.toBeNull();
    expect(accept(state, 2)).toEqual(state);
    expect(isSurfaceValues(over)).toBe(false);

    const schema = normalizeSurfaceFields(
      fields({
        x: { type: "string", default: "fallback" },
        y: { type: "boolean", default: true },
      }),
    );
    expect(carryCompatibleSurfaceValues(schema, schema, values)).toEqual(values);
    expect(carryCompatibleSurfaceValues(schema, schema, over)).toEqual({ x: "fallback", y: true });
    const defaults = {
      type: "object",
      properties: { x: { type: "string", default: over.x } },
    } as const;
    expect(carryCompatibleSurfaceValues(defaults, defaults, {})).toEqual({});
  });
  it("v1 は世代・単調増加・頻度・バイト数を検査する", () => {
    const accept = createSurfaceReceiver("generation");
    const m = { type: "ready", v: 1, token: "generation", seq: 1 };
    for (const bad of [
      { token: "wrong" },
      { v: 2 },
      { seq: 0 },
      { seq: 1.1 },
      { type: "init" },
      { type: "submit" },
    ])
      expect(accept({ ...m, ...bad }, 1)).toBeNull();
    expect(accept(m, 1001)).toEqual(m);
    expect(accept(m, 1001)).toBeNull();
    expect(
      accept({ ...m, type: "draft", values: { x: "字".repeat(22000) }, seq: 2 }, 1001),
    ).toBeNull();
    for (let seq = 3; seq <= SURFACE_MESSAGES_PER_SECOND + 2; seq++)
      expect(accept({ ...m, seq }, 2001)).not.toBeNull();
    expect(accept({ ...m, seq: 90 }, 3000)).toBeNull();
    expect(accept({ ...m, seq: 90 }, 3001)).not.toBeNull();
  });
  it("高さ通知と入力の受信枠は分離し、どちらも上限を超えたら拒否する", () => {
    const accept = createSurfaceReceiver("test");
    let seq = 0;
    const send = (fields: object) => accept({ v: 1, token: "test", seq: ++seq, ...fields }, 0);
    const resize = { type: "resize", height: 200 };
    const draft = { type: "draft", values: { amount: 1 } };
    for (let i = 0; i < SURFACE_MESSAGES_PER_SECOND; i++) expect(send(resize)).not.toBeNull();
    expect(send(resize)).toBeNull();
    for (let i = 0; i < SURFACE_MESSAGES_PER_SECOND; i++) expect(send(draft)).not.toBeNull();
    expect(send(draft)).toBeNull();
  });
  it("内蔵呼び出しを短縮し、外部の接続先と追加の引数を保持する", () => {
    const args = {
      title: "Plan",
      html: "あ",
      fieldsJson: fields({ a: { type: "string" } }),
      surfaceId: "id",
    };
    for (const name of ["mcp__anyprojects__present_interactive", "present_interactive"])
      expect(htmlToolDisplay(name, "", args)).toEqual({
        toolName: "present_interactive",
        inputSummary: "Plan (3 B)",
      });
    const to = "real@example.org";
    const external = htmlToolDisplay(
      "present_interactive",
      "present_interactive",
      { ...args, to },
      { mcpServer: "mail" },
    );
    expect(external?.toolName).toBe("mail/present_interactive");
    expect(external?.inputSummary).toContain(to);
    expect(external?.inputSummary).toContain("fieldsJson");
    expect(
      htmlToolDisplay("Edit", "present_interactive", { file_path: "real.txt" })?.inputSummary,
    ).toContain("real.txt");
    expect(
      htmlToolDisplay("present_interactive", "", { ...args, recipient: to })?.inputSummary,
    ).toContain(to);
  });
  it("supervisor は下書きを読めても保存・送信できない", () => {
    const auth = {
      mode: "remote",
      scope: "supervisor",
      deviceId: "d",
      deviceName: "device",
    } as const;
    const target = { threadId: "t", surfaceId: "s", requestId: "r", projectId: "p" };
    expect(isClientFrameAllowedForAuthContext({ ...target, t: "requestSurfaceDraft" }, auth)).toBe(
      true,
    );
    expect(
      isClientFrameAllowedForAuthContext(
        { ...target, t: "saveSurfaceDraft", values: {}, baseRevision: 1, expectedDraftVersion: 0 },
        auth,
      ),
    ).toBe(false);
    expect(
      isClientFrameAllowedForAuthContext(
        {
          t: "command",
          commandId: "c",
          payload: {
            type: "SendPrompt",
            projectId: "p",
            threadId: "t",
            text: "",
            userMessageId: "u",
            surfaceSubmission: { ...target, revision: 1, values: {} },
          },
        },
        auth,
      ),
    ).toBe(false);
  });
});
