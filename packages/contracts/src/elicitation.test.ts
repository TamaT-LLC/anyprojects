import { describe, expect, it } from "vitest";
import {
  authorizeElicitationResolution,
  elicitationRequiresInteractiveReview,
  inferElicitationSourceKind,
  isElicitationAction,
  isElicitationAllowedForTurn,
  isSafeElicitationRegexPattern,
  normalizeElicitationFormSchema,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecretElicitationContent,
  responseContainsFreeformInput,
  shouldAdvertiseFormElicitation,
  validateElicitationResponse,
} from "./elicitation.js";
import { REMOTE_SCOPE_FORBIDDEN_ERROR_CODE } from "./remote.js";

describe("elicitation contracts & pure functions", () => {
  it("enforces Alignment vs Delegation policy across thread roles and turn triggers", () => {
    expect(shouldAdvertiseFormElicitation({ role: "chat", origin: "primary" })).toBe(true);
    expect(shouldAdvertiseFormElicitation({ role: "coordinator", origin: "primary" })).toBe(true);
    expect(shouldAdvertiseFormElicitation({ role: "worker", origin: "btw", planId: null })).toBe(
      true,
    );
    expect(shouldAdvertiseFormElicitation({ role: "worker", origin: "fork", planId: null })).toBe(
      true,
    );
    expect(
      shouldAdvertiseFormElicitation({ role: "worker", origin: "spawned", planId: null }),
    ).toBe(false);
    expect(shouldAdvertiseFormElicitation({ role: "worker", origin: "arena", planId: null })).toBe(
      false,
    );
    expect(
      shouldAdvertiseFormElicitation({ role: "worker", origin: "fork", planId: "plan-1" }),
    ).toBe(false);

    expect(
      isElicitationAllowedForTurn(
        { role: "coordinator", origin: "primary" },
        { triggerKind: "user" },
      ),
    ).toBe(true);
    expect(
      isElicitationAllowedForTurn(
        { role: "coordinator", origin: "primary" },
        { triggerKind: "inbox" },
      ),
    ).toBe(false);
    expect(
      isElicitationAllowedForTurn(
        { role: "coordinator", origin: "primary" },
        { triggerKind: "subscription" },
      ),
    ).toBe(false);
  });

  it("normalizes Claude AskUserQuestion schemas with custom answer companions and option previews", () => {
    const res = normalizeElicitationFormSchema({
      type: "object",
      properties: {
        question_0: {
          type: "string",
          title: "Auth",
          oneOf: [
            {
              const: "OAuth 2.0",
              title: "OAuth 2.0",
              description: "Browser PKCE flow",
              _meta: {
                "_claude/askUserQuestionOption": {
                  preview: "const pkce = createPkce();",
                },
              },
            },
            { const: "API Key", title: "API Key" },
          ],
        },
        question_0_custom: {
          type: "string",
          title: "Other",
          description: "Type your own answer",
        },
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.hasSecretField).toBe(false);
    expect(res.hasFreeformField).toBe(true);
    const q0 = res.schema.properties["question_0"];
    const q0Custom = res.schema.properties["question_0_custom"];
    expect(q0?.type).toBe("string");
    if (q0?.type === "string") {
      expect(q0.oneOf?.[0]?.preview).toBe("const pkce = createPkce();");
    }
    expect(q0Custom?.type).toBe("string");
    if (q0Custom?.type === "string") {
      expect(q0Custom.companionOf).toBe("question_0");
      expect(q0Custom.companionRole).toBe("custom_answer");
    }
    expect(
      inferElicitationSourceKind({
        toolName: "AskUserQuestion",
        schema: res.schema,
      }),
    ).toBe("ask_user_question");
  });

  it("normalizes Codex user_input schemas with user_note companions and isSecret flags", () => {
    const res = normalizeElicitationFormSchema({
      type: "object",
      properties: {
        api_token: {
          type: "string",
          title: "Enter API token",
          minLength: 16,
          _meta: { codex: { isSecret: true } },
        },
        db_choice: {
          type: "string",
          title: "Choose DB",
          oneOf: [
            { const: "SQLite", title: "SQLite" },
            { const: "None of the above", title: "None of the above" },
          ],
        },
        db_choice_note: {
          type: "string",
          title: "Additional answer or note",
          _meta: { codex: { questionId: "db_choice", role: "user_note", isSecret: false } },
        },
      },
      required: ["api_token", "db_choice"],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.hasSecretField).toBe(true);
    expect(res.hasFreeformField).toBe(true);
    const note = res.schema.properties["db_choice_note"];
    expect(note?.type === "string" && note.companionOf).toBe("db_choice");
    expect(note?.type === "string" && note.companionRole).toBe("user_note");

    // Raw validation enforces minLength=16 on secret field
    const shortRaw = validateElicitationResponse(res.schema, "accept", {
      api_token: "too-short",
      db_choice: "SQLite",
    });
    expect(shortRaw.ok).toBe(false);

    const validRaw = validateElicitationResponse(res.schema, "accept", {
      api_token: "0123456789abcdef0123",
      db_choice: "SQLite",
    });
    expect(validRaw.ok).toBe(true);
    if (!validRaw.ok) return;

    // Redaction replaces secret with "[REDACTED]" (10 chars < minLength 16)
    const redacted = redactSecretElicitationContent(res.schema, validRaw.content);
    expect(redacted).toEqual({
      api_token: REDACTED_SECRET_PLACEHOLDER,
      db_choice: "SQLite",
    });

    // Pure Orchestrator validation with skipSecretFieldValues accepts "[REDACTED]" and rejects unredacted
    expect(
      validateElicitationResponse(res.schema, "accept", redacted, {
        skipSecretFieldValues: true,
      }).ok,
    ).toBe(true);
    expect(
      validateElicitationResponse(res.schema, "accept", validRaw.content, {
        skipSecretFieldValues: true,
      }).ok,
    ).toBe(false);
  });

  it("rejects unknown property types, invalid actions, and malformed payloads fail-closed", () => {
    const unknownType = normalizeElicitationFormSchema({
      type: "object",
      properties: {
        custom: { type: "_vendor_widget" },
      },
    });
    expect(unknownType.ok).toBe(false);

    const selectOnly = normalizeElicitationFormSchema({
      type: "object",
      properties: {
        choice: {
          type: "string",
          oneOf: [
            { const: "retry_fallback", title: "Retry with Opus" },
            { const: "cancelled", title: "Keep refusal" },
          ],
        },
      },
    });
    expect(selectOnly.ok).toBe(true);
    if (!selectOnly.ok) return;
    expect(selectOnly.hasFreeformField).toBe(false);
    expect(inferElicitationSourceKind({ schema: selectOnly.schema })).toBe("dialog");

    expect(isElicitationAction("invalid")).toBe(false);
    expect(validateElicitationResponse(selectOnly.schema, "invalid", undefined).ok).toBe(false);
    expect(
      validateElicitationResponse(selectOnly.schema, "decline", { choice: "cancelled" }).ok,
    ).toBe(false);
    expect(validateElicitationResponse(selectOnly.schema, "decline", undefined).ok).toBe(true);
  });

  it("enforces supervisor remote scope restrictions consistently", () => {
    const schemaRes = normalizeElicitationFormSchema({
      type: "object",
      properties: {
        pick: {
          type: "string",
          oneOf: [
            { const: "A", title: "Option A" },
            { const: "B", title: "Option B" },
          ],
        },
        pick_custom: {
          type: "string",
          title: "Other",
        },
      },
    });
    expect(schemaRes.ok).toBe(true);
    if (!schemaRes.ok) return;

    expect(responseContainsFreeformInput(schemaRes.schema, { pick: "A" })).toBe(false);
    expect(responseContainsFreeformInput(schemaRes.schema, { pick: "A", pick_custom: "  " })).toBe(
      false,
    );
    expect(
      responseContainsFreeformInput(schemaRes.schema, { pick: "A", pick_custom: "custom note" }),
    ).toBe(true);

    // Predefined choice only on trusted non-dialog -> allowed for supervisor
    expect(
      authorizeElicitationResolution({
        scope: "supervisor",
        trustLevel: "trusted",
        sourceKind: "ask_user_question",
        hasSecretField: false,
        action: "accept",
        containsFreeformInput: false,
      }).allowed,
    ).toBe(true);

    // Freeform note -> forbidden for supervisor
    const freeformAuth = authorizeElicitationResolution({
      scope: "supervisor",
      trustLevel: "trusted",
      sourceKind: "ask_user_question",
      hasSecretField: false,
      action: "accept",
      containsFreeformInput: true,
    });
    expect(freeformAuth).toMatchObject({
      allowed: false,
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
    });

    // Dialog (model fallback) -> forbidden for supervisor even without freeform
    expect(
      authorizeElicitationResolution({
        scope: "supervisor",
        trustLevel: "trusted",
        sourceKind: "dialog",
        hasSecretField: false,
        action: "accept",
        containsFreeformInput: false,
      }).allowed,
    ).toBe(false);

    // Untrusted -> forbidden for supervisor
    expect(
      authorizeElicitationResolution({
        scope: "supervisor",
        trustLevel: "untrusted",
        sourceKind: "ask_user_question",
        hasSecretField: false,
        action: "decline",
        containsFreeformInput: false,
      }).allowed,
    ).toBe(false);
  });

  it("strips plaintext defaults from isSecret fields, validates safe regex patterns, and rejects ReDoS patterns", () => {
    expect(isSafeElicitationRegexPattern("^[0-9]{6}$")).toBe(true);
    expect(isSafeElicitationRegexPattern("^(a+)+$")).toBe(false);
    expect(isSafeElicitationRegexPattern("^(a|aa)+$")).toBe(false);
    expect(isSafeElicitationRegexPattern("^([a-z]+)\\1$")).toBe(false);
    expect(isSafeElicitationRegexPattern("^(?=foo)bar$")).toBe(false);

    expect(
      normalizeElicitationFormSchema({
        type: "object",
        properties: {
          code: { type: "string", pattern: "^(a+)+$" },
        },
      }).ok,
    ).toBe(false);

    const normalized = normalizeElicitationFormSchema({
      type: "object",
      properties: {
        otp: {
          type: "string",
          pattern: "^[0-9]{6}$",
        },
        api_key: {
          type: "string",
          default: "sk-plaintext-default-should-be-stripped",
          _meta: { isSecret: true },
        },
        direct_secret_pin: {
          type: "integer",
          isSecret: true,
          default: 1234,
        },
      },
      required: ["otp"],
    });
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;

    const secretProp = normalized.schema.properties["api_key"];
    expect(secretProp?.type).toBe("string");
    if (secretProp?.type === "string") {
      expect(secretProp.default).toBeUndefined();
    }
    const secretPinProp = normalized.schema.properties["direct_secret_pin"];
    expect(secretPinProp?.type).toBe("integer");
    expect(secretPinProp?.isSecret).toBe(true);
    if (secretPinProp?.type === "integer") {
      expect(secretPinProp.default).toBeUndefined();
    }
    expect(normalized.hasSecretField).toBe(true);
    expect(
      redactSecretElicitationContent(normalized.schema, {
        otp: "123456",
        direct_secret_pin: 9876,
      }),
    ).toEqual({
      otp: "123456",
      direct_secret_pin: REDACTED_SECRET_PLACEHOLDER,
    });

    expect(validateElicitationResponse(normalized.schema, "accept", { otp: "12345" }).ok).toBe(
      false,
    );
    expect(validateElicitationResponse(normalized.schema, "accept", { otp: "123456" }).ok).toBe(
      true,
    );

    expect(elicitationRequiresInteractiveReview(undefined)).toBe(true);
    expect(
      elicitationRequiresInteractiveReview({
        trustLevel: "trusted",
        hasFreeformField: false,
        hasSecretField: false,
        sourceKind: "ask_user_question",
      }),
    ).toBe(false);
    expect(
      elicitationRequiresInteractiveReview({
        trustLevel: "untrusted",
        hasFreeformField: false,
        hasSecretField: false,
        sourceKind: "ask_user_question",
      }),
    ).toBe(true);
  });
});
