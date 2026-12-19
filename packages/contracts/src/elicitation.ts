import { utf8ByteLength } from "./daemon.js";
import type { ThreadOrigin, ThreadRole, TrustLevel, TurnTriggerKind } from "./domain.js";
import { type DecisionAuthorizationScope, REMOTE_SCOPE_FORBIDDEN_ERROR_CODE } from "./remote.js";

export const MAX_ELICITATION_PROPERTIES = 32;
export const MAX_ELICITATION_SCHEMA_BYTES = 65_536;
export const MAX_ELICITATION_MESSAGE_CHARS = 4_000;
export const MAX_ELICITATION_PREVIEW_CHARS = 8_000;
export const MAX_ELICITATION_RESPONSE_BYTES = 65_536;
export const REDACTED_SECRET_PLACEHOLDER = "[REDACTED]" as const;

export type ElicitationStatus = "pending" | "accepted" | "declined" | "cancelled" | "expired";

/**
 * Tracks whether a committed resolution was written to the live ACP subprocess stdin.
 * - `pending`: resolution committed, awaiting ACP stdin write confirmation
 * - `delivered`: written to ACP subprocess stdin
 * - `unconfirmed`: daemon restarted while `deliveryStatus` was still `pending` (never auto-resent)
 * - `failed`: ACP route was already closed or stdin write failed
 */
export type ElicitationDeliveryStatus = "pending" | "delivered" | "unconfirmed" | "failed";

export type ElicitationAction = "accept" | "decline" | "cancel";

export type ElicitationDeliveryMode = "sync" | "async";

export type ElicitationSourceKind =
  | "ask_user_question"
  | "user_input"
  | "mcp_elicitation"
  | "dialog"
  | "other";

export type ElicitationStringFormat = "email" | "uri" | "date" | "date-time";

export type ElicitationCompanionRole = "custom_answer" | "user_note";

export interface ElicitationEnumOption {
  readonly const: string;
  readonly title: string;
  readonly description?: string | null;
  readonly preview?: string | null;
}

export type ElicitationMultiSelectItems =
  | {
      readonly type: "string";
      readonly enum: readonly string[];
    }
  | {
      readonly anyOf: readonly ElicitationEnumOption[];
    };

export type ElicitationPropertySchema =
  | {
      readonly type: "string";
      readonly title?: string | null;
      readonly description?: string | null;
      readonly minLength?: number | null;
      readonly maxLength?: number | null;
      readonly pattern?: string | null;
      readonly format?: ElicitationStringFormat | null;
      readonly default?: string | null;
      readonly enum?: readonly string[] | null;
      readonly oneOf?: readonly ElicitationEnumOption[] | null;
      readonly isSecret?: boolean;
      readonly companionOf?: string | null;
      readonly companionRole?: ElicitationCompanionRole | null;
    }
  | {
      readonly type: "number" | "integer";
      readonly title?: string | null;
      readonly description?: string | null;
      readonly minimum?: number | null;
      readonly maximum?: number | null;
      readonly default?: number | null;
      readonly isSecret?: boolean;
    }
  | {
      readonly type: "boolean";
      readonly title?: string | null;
      readonly description?: string | null;
      readonly default?: boolean | null;
      readonly isSecret?: boolean;
    }
  | {
      readonly type: "array";
      readonly title?: string | null;
      readonly description?: string | null;
      readonly minItems?: number | null;
      readonly maxItems?: number | null;
      readonly default?: readonly string[] | null;
      readonly items: ElicitationMultiSelectItems;
      readonly isSecret?: boolean;
    };

export interface ElicitationFormSchema {
  readonly type: "object";
  readonly title?: string | null;
  readonly description?: string | null;
  readonly properties: Readonly<Record<string, ElicitationPropertySchema>>;
  readonly required?: readonly string[] | null;
}

export type ElicitationContentValue = string | number | boolean | readonly string[];

export type ElicitationResponseContent = Readonly<Record<string, ElicitationContentValue>>;

export interface Elicitation {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly engineGeneration: number;
  readonly acpRequestId: string;
  readonly toolCallId: string | null;
  readonly sourceKind: ElicitationSourceKind;
  readonly delivery: ElicitationDeliveryMode;
  readonly trustLevel: TrustLevel;
  readonly subscriptionId?: string | null;
  readonly message: string;
  readonly requestedSchema: ElicitationFormSchema;
  readonly hasSecretField: boolean;
  readonly hasFreeformField: boolean;
  readonly autoResolutionAt: number | null;
  readonly status: ElicitationStatus;
  readonly deliveryStatus: ElicitationDeliveryStatus;
  readonly responseAction: ElicitationAction | null;
  readonly responseContent: ElicitationResponseContent | null;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
}

export interface NormalizedElicitationSchemaSuccess {
  readonly ok: true;
  readonly schema: ElicitationFormSchema;
  readonly hasSecretField: boolean;
  readonly hasFreeformField: boolean;
}

export interface NormalizedElicitationSchemaFailure {
  readonly ok: false;
  readonly reason: string;
}

export type NormalizedElicitationSchemaResult =
  | NormalizedElicitationSchemaSuccess
  | NormalizedElicitationSchemaFailure;

export type ValidateElicitationResponseResult =
  | {
      readonly ok: true;
      readonly action: ElicitationAction;
      readonly content: ElicitationResponseContent | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface AuthorizeElicitationResolutionInput {
  readonly scope: DecisionAuthorizationScope;
  readonly trustLevel: TrustLevel;
  readonly sourceKind: ElicitationSourceKind;
  readonly hasSecretField: boolean;
  readonly action: ElicitationAction;
  readonly containsFreeformInput: boolean;
}

export type ElicitationResolutionAuthResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: typeof REMOTE_SCOPE_FORBIDDEN_ERROR_CODE;
      readonly reason: string;
    };

const VALID_ACTIONS: ReadonlySet<string> = new Set(["accept", "decline", "cancel"]);
const VALID_STRING_FORMATS: ReadonlySet<string> = new Set(["email", "uri", "date", "date-time"]);
const CLAUDE_CUSTOM_FIELD_RE = /^(question_\d+)_custom$/;
const CLAUDE_OPTION_META_KEY = "_claude/askUserQuestionOption";
const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_FORMAT_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_FORMAT_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/i;

function isQuantifierStart(ch: string | undefined): boolean {
  return ch === "*" || ch === "+" || ch === "?" || ch === "{";
}

/**
 * Validates that a JSON Schema `pattern` compiles as a Unicode RegExp and is free of
 * ReDoS constructs (nested quantifiers / quantified alternations / backreferences / lookarounds).
 */
export function isSafeElicitationRegexPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > 256) {
    return false;
  }
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        return false;
      }
      // Reject backreferences (\1..\9, \k<name>) which can exhibit exponential backtracking.
      if (!inCharClass && ((next >= "1" && next <= "9") || next === "k")) {
        return false;
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      // Reject lookahead / lookbehind assertions (?=, ?!, ?<=, ?<!)
      if (pattern[i + 1] === "?") {
        const look = pattern[i + 2];
        const look2 = pattern[i + 3];
        if (look === "=" || look === "!" || (look === "<" && (look2 === "=" || look2 === "!"))) {
          return false;
        }
      }
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === ")") {
      const completed = groupStack.pop();
      if (!completed) {
        return false;
      }
      const followedByQuantifier = isQuantifierStart(pattern[i + 1]);
      if (followedByQuantifier && (completed.hasQuantifier || completed.hasAlternation)) {
        return false;
      }
      const parent = groupStack.at(-1);
      if (parent) {
        if (completed.hasQuantifier || followedByQuantifier) {
          parent.hasQuantifier = true;
        }
      }
      continue;
    }
    if (ch === "|") {
      const top = groupStack.at(-1);
      if (top) {
        top.hasAlternation = true;
      }
      continue;
    }
    if (isQuantifierStart(ch)) {
      const top = groupStack.at(-1);
      if (top) {
        top.hasQuantifier = true;
      }
    }
  }
  if (inCharClass || groupStack.length > 0) {
    return false;
  }
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clampString(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  let end = maxChars;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

function optionalNullableString(raw: unknown, maxChars = 4_000): string | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  return clampString(raw, maxChars);
}

function extractSecretFlag(
  propKey: string,
  rawProp: Record<string, unknown>,
  propMeta: Record<string, unknown> | null,
  requestMeta: Record<string, unknown> | null,
): boolean {
  if (
    rawProp["isSecret"] === true ||
    rawProp["is_secret"] === true ||
    rawProp["secret"] === true ||
    rawProp["format"] === "password"
  ) {
    return true;
  }
  if (propMeta) {
    if (propMeta["isSecret"] === true || propMeta["is_secret"] === true) {
      return true;
    }
    const codexMeta = isPlainRecord(propMeta["codex"]) ? propMeta["codex"] : null;
    if (codexMeta?.["isSecret"] === true || codexMeta?.["is_secret"] === true) {
      return true;
    }
  }
  if (requestMeta) {
    const reqCodex = isPlainRecord(requestMeta["codex"]) ? requestMeta["codex"] : null;
    if (reqCodex) {
      const fields = isPlainRecord(reqCodex["fields"]) ? reqCodex["fields"] : null;
      const fieldEntry = fields && isPlainRecord(fields[propKey]) ? fields[propKey] : null;
      if (fieldEntry?.["isSecret"] === true || fieldEntry?.["is_secret"] === true) {
        return true;
      }
      if (Array.isArray(reqCodex["questions"])) {
        for (const q of reqCodex["questions"]) {
          if (
            isPlainRecord(q) &&
            q["id"] === propKey &&
            (q["isSecret"] === true || q["is_secret"] === true)
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function parseEnumOptions(
  rawOptions: unknown,
):
  | { readonly ok: true; readonly options: readonly ElicitationEnumOption[] }
  | { readonly ok: false; readonly reason: string } {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0 || rawOptions.length > 256) {
    return { ok: false, reason: "Enum options array must contain between 1 and 256 entries." };
  }
  const out: ElicitationEnumOption[] = [];
  for (const item of rawOptions) {
    if (!isPlainRecord(item)) {
      return { ok: false, reason: "Enum option must be an object." };
    }
    const constVal = item["const"];
    const titleVal = item["title"];
    if (typeof constVal !== "string" || typeof titleVal !== "string") {
      return { ok: false, reason: "Enum option requires string 'const' and 'title'." };
    }
    const description = optionalNullableString(item["description"], 1_000);
    const meta = isPlainRecord(item["_meta"]) ? item["_meta"] : null;
    const claudeOptMeta =
      meta && isPlainRecord(meta[CLAUDE_OPTION_META_KEY]) ? meta[CLAUDE_OPTION_META_KEY] : null;
    const preview =
      claudeOptMeta && typeof claudeOptMeta["preview"] === "string"
        ? clampString(claudeOptMeta["preview"], MAX_ELICITATION_PREVIEW_CHARS)
        : undefined;
    out.push({
      const: constVal,
      title: titleVal,
      ...(description !== undefined ? { description } : {}),
      ...(preview !== undefined ? { preview } : {}),
    });
  }
  return { ok: true, options: out };
}

function parseStringEnumArray(
  rawEnum: unknown,
):
  | { readonly ok: true; readonly values: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  if (!Array.isArray(rawEnum) || rawEnum.length === 0 || rawEnum.length > 256) {
    return { ok: false, reason: "String enum array must contain between 1 and 256 entries." };
  }
  const values: string[] = [];
  for (const v of rawEnum) {
    if (typeof v !== "string") {
      return { ok: false, reason: "String enum entries must all be strings." };
    }
    values.push(v);
  }
  return { ok: true, values };
}

export function isElicitationAction(value: unknown): value is ElicitationAction {
  return typeof value === "string" && VALID_ACTIONS.has(value);
}

/**
 * Alignment vs Delegation policy (`INV-ELC-001`):
 * Advertise `elicitation.form` on interactive conversations (`chat`, `coordinator`, and direct
 * `/btw` or `/fork` workers outside ExecutionPlans); keep autonomous `spawned`/`arena`/Plan
 * workers non-blocking via `finish(needs_input)` -> `escalate_decision`.
 */
export function shouldAdvertiseFormElicitation(thread: {
  readonly role: ThreadRole;
  readonly origin: ThreadOrigin;
  readonly planId?: string | null | undefined;
}): boolean {
  if (thread.role === "chat" || thread.role === "coordinator") {
    return true;
  }
  if (thread.role === "worker") {
    return (thread.origin === "btw" || thread.origin === "fork") && !thread.planId;
  }
  return false;
}

/**
 * Runtime turn-level gate (`INV-ELC-001`):
 * Coordinator sessions advertise `elicitation.form` for human alignment turns (`triggerKind === "user"`),
 * while background aggregation turns (`"inbox"`, `"subscription"`, `"handover"`, etc.) reject
 * interactive form elicitation so `coordinator_inbox` processing never stalls.
 */
export function isElicitationAllowedForTurn(
  thread: {
    readonly role: ThreadRole;
    readonly origin: ThreadOrigin;
    readonly planId?: string | null | undefined;
  },
  turn: {
    readonly triggerKind: TurnTriggerKind;
  },
): boolean {
  if (!shouldAdvertiseFormElicitation(thread)) {
    return false;
  }
  if (thread.role === "coordinator") {
    return turn.triggerKind === "user";
  }
  return true;
}

export function sanitizeElicitationMessage(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  return clampString(raw.trim(), MAX_ELICITATION_MESSAGE_CHARS);
}

/**
 * Validates and normalizes an incoming ACP `ElicitationSchema` (`mode === "form"`).
 * Rejects unknown/custom property types fail-closed as required by the ACP v1 specification.
 */
export function normalizeElicitationFormSchema(
  rawSchema: unknown,
  rawMeta?: unknown,
): NormalizedElicitationSchemaResult {
  const requestMeta = isPlainRecord(rawMeta) ? rawMeta : null;
  if (!isPlainRecord(rawSchema)) {
    return { ok: false, reason: "Elicitation requestedSchema must be a JSON object." };
  }
  let serializedSchema: string;
  try {
    serializedSchema = JSON.stringify(rawSchema);
  } catch {
    return { ok: false, reason: "Elicitation requestedSchema is not serializable." };
  }
  if (utf8ByteLength(serializedSchema) > MAX_ELICITATION_SCHEMA_BYTES) {
    return {
      ok: false,
      reason: `Elicitation requestedSchema exceeds ${MAX_ELICITATION_SCHEMA_BYTES} bytes.`,
    };
  }

  const schemaType = rawSchema["type"];
  if (schemaType !== undefined && schemaType !== null && schemaType !== "object") {
    return { ok: false, reason: `Unsupported elicitation schema type: ${String(schemaType)}` };
  }

  const rawProps = rawSchema["properties"] ?? {};
  if (!isPlainRecord(rawProps)) {
    return { ok: false, reason: "Elicitation schema 'properties' must be an object." };
  }
  const propEntries = Object.entries(rawProps);
  if (propEntries.length > MAX_ELICITATION_PROPERTIES) {
    return {
      ok: false,
      reason: `Elicitation schema exceeds maximum of ${MAX_ELICITATION_PROPERTIES} properties.`,
    };
  }

  const rawPropKeySet = new Set(Object.keys(rawProps));
  const preliminaryProps: Record<
    string,
    { prop: ElicitationPropertySchema; meta: Record<string, unknown> | null }
  > = {};

  for (const [propKey, rawProp] of propEntries) {
    if (
      propKey.length === 0 ||
      propKey.length > 128 ||
      propKey === "__proto__" ||
      propKey === "constructor" ||
      propKey === "prototype"
    ) {
      return { ok: false, reason: `Invalid elicitation property name: ${propKey}` };
    }
    if (!isPlainRecord(rawProp)) {
      return { ok: false, reason: `Property '${propKey}' schema must be an object.` };
    }
    const propType = rawProp["type"];
    const propMeta = isPlainRecord(rawProp["_meta"]) ? rawProp["_meta"] : null;
    const isSecret = extractSecretFlag(propKey, rawProp, propMeta, requestMeta);
    const title = optionalNullableString(rawProp["title"], 500);
    const description = optionalNullableString(rawProp["description"], 2_000);

    switch (propType) {
      case "string": {
        let oneOf: readonly ElicitationEnumOption[] | null | undefined;
        let enumValues: readonly string[] | null | undefined;

        if (rawProp["oneOf"] !== undefined && rawProp["oneOf"] !== null) {
          const parsedOneOf = parseEnumOptions(rawProp["oneOf"]);
          if (!parsedOneOf.ok) {
            return { ok: false, reason: `Property '${propKey}' oneOf: ${parsedOneOf.reason}` };
          }
          oneOf = parsedOneOf.options;
        } else if (rawProp["enum"] !== undefined && rawProp["enum"] !== null) {
          const parsedEnum = parseStringEnumArray(rawProp["enum"]);
          if (!parsedEnum.ok) {
            return { ok: false, reason: `Property '${propKey}' enum: ${parsedEnum.reason}` };
          }
          if (Array.isArray(rawProp["enumNames"])) {
            const names = rawProp["enumNames"];
            oneOf = parsedEnum.values.map((val, idx) => ({
              const: val,
              title: typeof names[idx] === "string" ? (names[idx] as string) : val,
            }));
          } else {
            enumValues = parsedEnum.values;
          }
        }

        const rawMinLen = rawProp["minLength"];
        const rawMaxLen = rawProp["maxLength"];
        if (
          rawMinLen !== undefined &&
          rawMinLen !== null &&
          (typeof rawMinLen !== "number" || !Number.isInteger(rawMinLen) || rawMinLen < 0)
        ) {
          return { ok: false, reason: `Property '${propKey}' has invalid minLength.` };
        }
        if (
          rawMaxLen !== undefined &&
          rawMaxLen !== null &&
          (typeof rawMaxLen !== "number" || !Number.isInteger(rawMaxLen) || rawMaxLen < 0)
        ) {
          return { ok: false, reason: `Property '${propKey}' has invalid maxLength.` };
        }
        if (
          typeof rawMinLen === "number" &&
          typeof rawMaxLen === "number" &&
          rawMinLen > rawMaxLen
        ) {
          return { ok: false, reason: `Property '${propKey}' minLength exceeds maxLength.` };
        }

        const rawFormat = rawProp["format"];
        let format: ElicitationStringFormat | null | undefined;
        if (rawFormat !== undefined && rawFormat !== null) {
          if (typeof rawFormat !== "string" || !VALID_STRING_FORMATS.has(rawFormat)) {
            return {
              ok: false,
              reason: `Property '${propKey}' has unsupported string format: ${String(rawFormat)}`,
            };
          }
          format = rawFormat as ElicitationStringFormat;
        }

        let pattern: string | null | undefined;
        const rawPattern = rawProp["pattern"];
        if (rawPattern !== undefined) {
          if (rawPattern === null) {
            pattern = null;
          } else if (typeof rawPattern !== "string" || !isSafeElicitationRegexPattern(rawPattern)) {
            return {
              ok: false,
              reason: `Property '${propKey}' has invalid or unsafe regex pattern.`,
            };
          } else {
            pattern = rawPattern;
          }
        }
        const defaultVal = isSecret
          ? undefined
          : rawProp["default"] === null
            ? null
            : typeof rawProp["default"] === "string"
              ? clampString(rawProp["default"], 4_000)
              : undefined;

        preliminaryProps[propKey] = {
          meta: propMeta,
          prop: {
            type: "string",
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(typeof rawMinLen === "number" ? { minLength: rawMinLen } : {}),
            ...(typeof rawMaxLen === "number" ? { maxLength: rawMaxLen } : {}),
            ...(pattern !== undefined ? { pattern } : {}),
            ...(format !== undefined ? { format } : {}),
            ...(defaultVal !== undefined ? { default: defaultVal } : {}),
            ...(enumValues !== undefined ? { enum: enumValues } : {}),
            ...(oneOf !== undefined ? { oneOf } : {}),
            ...(isSecret ? { isSecret: true } : {}),
          },
        };
        break;
      }

      case "number":
      case "integer": {
        const rawMin = rawProp["minimum"];
        const rawMax = rawProp["maximum"];
        const checkBound = (b: unknown): boolean =>
          typeof b === "number" &&
          Number.isFinite(b) &&
          (propType === "number" || Number.isInteger(b));
        if (rawMin !== undefined && rawMin !== null && !checkBound(rawMin)) {
          return { ok: false, reason: `Property '${propKey}' has invalid minimum.` };
        }
        if (rawMax !== undefined && rawMax !== null && !checkBound(rawMax)) {
          return { ok: false, reason: `Property '${propKey}' has invalid maximum.` };
        }
        if (typeof rawMin === "number" && typeof rawMax === "number" && rawMin > rawMax) {
          return { ok: false, reason: `Property '${propKey}' minimum exceeds maximum.` };
        }
        const rawDefault = rawProp["default"];
        const defaultVal = isSecret
          ? undefined
          : rawDefault === null
            ? null
            : checkBound(rawDefault)
              ? (rawDefault as number)
              : undefined;

        preliminaryProps[propKey] = {
          meta: propMeta,
          prop: {
            type: propType,
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(typeof rawMin === "number" ? { minimum: rawMin } : {}),
            ...(typeof rawMax === "number" ? { maximum: rawMax } : {}),
            ...(defaultVal !== undefined ? { default: defaultVal } : {}),
            ...(isSecret ? { isSecret: true } : {}),
          },
        };
        break;
      }

      case "boolean": {
        const rawDefault = rawProp["default"];
        const defaultVal = isSecret
          ? undefined
          : rawDefault === null
            ? null
            : typeof rawDefault === "boolean"
              ? rawDefault
              : undefined;
        preliminaryProps[propKey] = {
          meta: propMeta,
          prop: {
            type: "boolean",
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(defaultVal !== undefined ? { default: defaultVal } : {}),
            ...(isSecret ? { isSecret: true } : {}),
          },
        };
        break;
      }

      case "array": {
        const rawItems = rawProp["items"];
        if (!isPlainRecord(rawItems)) {
          return { ok: false, reason: `Array property '${propKey}' requires an 'items' object.` };
        }
        let items: ElicitationMultiSelectItems;
        if (rawItems["anyOf"] !== undefined && rawItems["anyOf"] !== null) {
          const parsedAnyOf = parseEnumOptions(rawItems["anyOf"]);
          if (!parsedAnyOf.ok) {
            return {
              ok: false,
              reason: `Property '${propKey}' items.anyOf: ${parsedAnyOf.reason}`,
            };
          }
          items = { anyOf: parsedAnyOf.options };
        } else if (rawItems["type"] === "string" && rawItems["enum"] !== undefined) {
          const parsedEnum = parseStringEnumArray(rawItems["enum"]);
          if (!parsedEnum.ok) {
            return { ok: false, reason: `Property '${propKey}' items.enum: ${parsedEnum.reason}` };
          }
          if (Array.isArray(rawItems["enumNames"])) {
            const names = rawItems["enumNames"];
            items = {
              anyOf: parsedEnum.values.map((val, idx) => ({
                const: val,
                title: typeof names[idx] === "string" ? (names[idx] as string) : val,
              })),
            };
          } else {
            items = { type: "string", enum: parsedEnum.values };
          }
        } else {
          return {
            ok: false,
            reason: `Array property '${propKey}' items must declare 'anyOf' or string 'enum'.`,
          };
        }

        const rawMinItems = rawProp["minItems"];
        const rawMaxItems = rawProp["maxItems"];
        if (
          rawMinItems !== undefined &&
          rawMinItems !== null &&
          (typeof rawMinItems !== "number" || !Number.isInteger(rawMinItems) || rawMinItems < 0)
        ) {
          return { ok: false, reason: `Property '${propKey}' has invalid minItems.` };
        }
        if (
          rawMaxItems !== undefined &&
          rawMaxItems !== null &&
          (typeof rawMaxItems !== "number" || !Number.isInteger(rawMaxItems) || rawMaxItems < 0)
        ) {
          return { ok: false, reason: `Property '${propKey}' has invalid maxItems.` };
        }
        if (
          typeof rawMinItems === "number" &&
          typeof rawMaxItems === "number" &&
          rawMinItems > rawMaxItems
        ) {
          return { ok: false, reason: `Property '${propKey}' minItems exceeds maxItems.` };
        }
        const defaultArr = isSecret
          ? undefined
          : Array.isArray(rawProp["default"])
            ? rawProp["default"].filter((v): v is string => typeof v === "string")
            : rawProp["default"] === null
              ? null
              : undefined;

        preliminaryProps[propKey] = {
          meta: propMeta,
          prop: {
            type: "array",
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(typeof rawMinItems === "number" ? { minItems: rawMinItems } : {}),
            ...(typeof rawMaxItems === "number" ? { maxItems: rawMaxItems } : {}),
            ...(defaultArr !== undefined ? { default: defaultArr } : {}),
            items,
            ...(isSecret ? { isSecret: true } : {}),
          },
        };
        break;
      }

      default:
        return {
          ok: false,
          reason: `Unsupported elicitation property type on '${propKey}': ${String(propType)}`,
        };
    }
  }

  // Second pass: link companion custom-answer / user-note fields and compute security flags
  const normalizedProperties: Record<string, ElicitationPropertySchema> = {};
  let hasSecretField = false;
  let hasFreeformField = false;

  for (const [propKey, entry] of Object.entries(preliminaryProps)) {
    let finalProp = entry.prop;
    if (finalProp.type === "string" && !finalProp.oneOf && !finalProp.enum) {
      let companionOf: string | undefined;
      let companionRole: ElicitationCompanionRole | undefined;

      const codexMeta =
        entry.meta && isPlainRecord(entry.meta["codex"]) ? entry.meta["codex"] : null;
      if (
        codexMeta?.["role"] === "user_note" &&
        typeof codexMeta["questionId"] === "string" &&
        rawPropKeySet.has(codexMeta["questionId"]) &&
        codexMeta["questionId"] !== propKey
      ) {
        companionOf = codexMeta["questionId"];
        companionRole = "user_note";
      } else {
        const claudeMatch = CLAUDE_CUSTOM_FIELD_RE.exec(propKey);
        const parentKey = claudeMatch?.[1];
        const parentEntry = parentKey ? preliminaryProps[parentKey] : undefined;
        if (
          parentKey &&
          parentEntry &&
          ((parentEntry.prop.type === "string" &&
            Boolean(parentEntry.prop.oneOf || parentEntry.prop.enum)) ||
            parentEntry.prop.type === "array")
        ) {
          companionOf = parentKey;
          companionRole = "custom_answer";
        }
      }

      if (companionOf && companionRole) {
        finalProp = {
          ...finalProp,
          companionOf,
          companionRole,
        };
      }
    }

    if (finalProp.isSecret === true) {
      hasSecretField = true;
    }
    if (isPropertyFreeform(finalProp)) {
      hasFreeformField = true;
    }
    normalizedProperties[propKey] = finalProp;
  }

  let requiredList: readonly string[] | null | undefined;
  const rawRequired = rawSchema["required"];
  if (rawRequired !== undefined && rawRequired !== null) {
    if (!Array.isArray(rawRequired)) {
      return { ok: false, reason: "Elicitation schema 'required' must be an array of strings." };
    }
    const filtered: string[] = [];
    for (const reqKey of rawRequired) {
      if (typeof reqKey !== "string" || !Object.hasOwn(normalizedProperties, reqKey)) {
        return {
          ok: false,
          reason: `Elicitation schema 'required' references unknown property: ${String(reqKey)}`,
        };
      }
      if (!filtered.includes(reqKey)) {
        filtered.push(reqKey);
      }
    }
    requiredList = filtered;
  }

  const schemaTitle = optionalNullableString(rawSchema["title"], 500);
  const schemaDescription = optionalNullableString(rawSchema["description"], 2_000);

  return {
    ok: true,
    schema: {
      type: "object",
      ...(schemaTitle !== undefined ? { title: schemaTitle } : {}),
      ...(schemaDescription !== undefined ? { description: schemaDescription } : {}),
      properties: normalizedProperties,
      ...(requiredList !== undefined ? { required: requiredList } : {}),
    },
    hasSecretField,
    hasFreeformField,
  };
}

export function isPropertyFreeform(prop: ElicitationPropertySchema): boolean {
  if (prop.type === "number" || prop.type === "integer") {
    return true;
  }
  if (prop.type === "string") {
    return !prop.oneOf && !prop.enum;
  }
  return false;
}

export function inferElicitationSourceKind(params: {
  readonly toolName?: string | undefined;
  readonly toolCallId?: string | null | undefined;
  readonly mcpServer?: string | undefined;
  readonly schema: ElicitationFormSchema;
  readonly meta?: unknown;
}): ElicitationSourceKind {
  const keys = Object.keys(params.schema.properties);
  const choiceProp =
    keys.length === 1 && keys[0] === "choice" ? params.schema.properties["choice"] : undefined;
  if (
    choiceProp?.type === "string" &&
    choiceProp.oneOf?.some((opt) => opt.const === "retry_fallback")
  ) {
    return "dialog";
  }

  if (
    params.toolName === "AskUserQuestion" ||
    (typeof params.toolCallId === "string" && params.toolCallId.startsWith("confirm_")) ||
    Object.values(params.schema.properties).some(
      (p) => p.type === "string" && p.companionRole === "custom_answer",
    )
  ) {
    return "ask_user_question";
  }

  const metaRecord = isPlainRecord(params.meta) ? params.meta : null;
  if (
    params.toolName === "request_user_input" ||
    params.toolName === "request_user_input_async" ||
    (metaRecord !== null && isPlainRecord(metaRecord["codex"])) ||
    Object.values(params.schema.properties).some(
      (p) => p.type === "string" && p.companionRole === "user_note",
    )
  ) {
    return "user_input";
  }

  if (params.mcpServer !== undefined && params.mcpServer.length > 0) {
    return "mcp_elicitation";
  }

  return "other";
}

function validateStringFormat(format: ElicitationStringFormat, value: string): boolean {
  switch (format) {
    case "email":
      return EMAIL_FORMAT_RE.test(value);
    case "date": {
      if (!DATE_FORMAT_RE.test(value)) {
        return false;
      }
      const parsed = Date.parse(`${value}T00:00:00Z`);
      return Number.isFinite(parsed);
    }
    case "date-time":
      return DATE_TIME_FORMAT_RE.test(value) && Number.isFinite(Date.parse(value));
    case "uri": {
      try {
        const u = new URL(value);
        return u.protocol.length > 1;
      } catch {
        return false;
      }
    }
  }
}

/**
 * Validates user response payload against `ElicitationFormSchema`.
 * - Gateway validates raw values (`skipSecretFieldValues: false`).
 * - Pure Orchestrator validates redacted values (`skipSecretFieldValues: true`), where any present
 *   `isSecret` field must equal `"[REDACTED]"`.
 */
export function validateElicitationResponse(
  schema: ElicitationFormSchema,
  action: unknown,
  content: unknown,
  options?: { readonly skipSecretFieldValues?: boolean },
): ValidateElicitationResponseResult {
  if (!isElicitationAction(action)) {
    return {
      ok: false,
      reason: `Invalid elicitation action: expected 'accept' | 'decline' | 'cancel'.`,
    };
  }

  if (action !== "accept") {
    if (content !== undefined && content !== null) {
      if (!isPlainRecord(content) || Object.keys(content).length > 0) {
        return {
          ok: false,
          reason: `Elicitation '${action}' must not include non-empty content.`,
        };
      }
    }
    return { ok: true, action, content: null };
  }

  const rawContent: Record<string, unknown> =
    content === undefined || content === null
      ? {}
      : isPlainRecord(content)
        ? content
        : (null as unknown as Record<string, unknown>);
  if (rawContent === null) {
    return { ok: false, reason: "Elicitation 'accept' content must be a plain JSON object." };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(rawContent);
  } catch {
    return { ok: false, reason: "Elicitation response content is not serializable." };
  }
  if (utf8ByteLength(serialized) > MAX_ELICITATION_RESPONSE_BYTES) {
    return {
      ok: false,
      reason: `Elicitation response content exceeds ${MAX_ELICITATION_RESPONSE_BYTES} bytes.`,
    };
  }

  const props = schema.properties;
  for (const key of Object.keys(rawContent)) {
    if (!Object.hasOwn(props, key)) {
      return { ok: false, reason: `Unknown elicitation field '${key}'.` };
    }
  }

  const requiredSet = new Set(schema.required ?? []);
  for (const reqKey of requiredSet) {
    if (!Object.hasOwn(rawContent, reqKey) || rawContent[reqKey] === undefined) {
      return { ok: false, reason: `Required elicitation field '${reqKey}' is missing.` };
    }
  }

  const skipSecret = options?.skipSecretFieldValues === true;
  const validated: Record<string, ElicitationContentValue> = {};

  for (const [key, rawVal] of Object.entries(rawContent)) {
    if (rawVal === undefined) {
      continue;
    }
    const prop = props[key];
    if (!prop) {
      return { ok: false, reason: `Unknown elicitation field '${key}'.` };
    }

    if (prop.isSecret === true && skipSecret) {
      if (rawVal !== REDACTED_SECRET_PLACEHOLDER) {
        return {
          ok: false,
          reason: `Secret elicitation field '${key}' must be redacted before persistence.`,
        };
      }
      validated[key] = REDACTED_SECRET_PLACEHOLDER;
      continue;
    }

    switch (prop.type) {
      case "string": {
        if (typeof rawVal !== "string") {
          return { ok: false, reason: `Field '${key}' must be a string.` };
        }
        if (prop.oneOf) {
          if (!prop.oneOf.some((opt) => opt.const === rawVal)) {
            return { ok: false, reason: `Field '${key}' does not match any allowed option.` };
          }
        } else if (prop.enum) {
          if (!prop.enum.includes(rawVal)) {
            return { ok: false, reason: `Field '${key}' does not match any allowed enum value.` };
          }
        }
        if (typeof prop.minLength === "number" && rawVal.length < prop.minLength) {
          return {
            ok: false,
            reason: `Field '${key}' must be at least ${prop.minLength} characters.`,
          };
        }
        if (typeof prop.maxLength === "number" && rawVal.length > prop.maxLength) {
          return {
            ok: false,
            reason: `Field '${key}' must be at most ${prop.maxLength} characters.`,
          };
        }
        if (prop.format && (rawVal.length > 0 || requiredSet.has(key))) {
          if (!validateStringFormat(prop.format, rawVal)) {
            return {
              ok: false,
              reason: `Field '${key}' must be a valid ${prop.format}.`,
            };
          }
        }
        if (prop.pattern && (rawVal.length > 0 || requiredSet.has(key))) {
          if (!new RegExp(prop.pattern, "u").test(rawVal)) {
            return {
              ok: false,
              reason: `Field '${key}' does not match required pattern.`,
            };
          }
        }
        validated[key] = rawVal;
        break;
      }

      case "number":
      case "integer": {
        if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
          return { ok: false, reason: `Field '${key}' must be a finite number.` };
        }
        if (prop.type === "integer" && !Number.isInteger(rawVal)) {
          return { ok: false, reason: `Field '${key}' must be an integer.` };
        }
        if (typeof prop.minimum === "number" && rawVal < prop.minimum) {
          return { ok: false, reason: `Field '${key}' must be >= ${prop.minimum}.` };
        }
        if (typeof prop.maximum === "number" && rawVal > prop.maximum) {
          return { ok: false, reason: `Field '${key}' must be <= ${prop.maximum}.` };
        }
        validated[key] = rawVal;
        break;
      }

      case "boolean": {
        if (typeof rawVal !== "boolean") {
          return { ok: false, reason: `Field '${key}' must be a boolean.` };
        }
        validated[key] = rawVal;
        break;
      }

      case "array": {
        if (!Array.isArray(rawVal) || !rawVal.every((item) => typeof item === "string")) {
          return { ok: false, reason: `Field '${key}' must be an array of strings.` };
        }
        const allowedValues =
          "anyOf" in prop.items
            ? new Set(prop.items.anyOf.map((o) => o.const))
            : new Set(prop.items.enum);
        for (const item of rawVal) {
          if (!allowedValues.has(item)) {
            return {
              ok: false,
              reason: `Field '${key}' contains disallowed selection '${item}'.`,
            };
          }
        }
        if (typeof prop.minItems === "number" && rawVal.length < prop.minItems) {
          return {
            ok: false,
            reason: `Field '${key}' requires at least ${prop.minItems} selection(s).`,
          };
        }
        if (typeof prop.maxItems === "number" && rawVal.length > prop.maxItems) {
          return {
            ok: false,
            reason: `Field '${key}' allows at most ${prop.maxItems} selection(s).`,
          };
        }
        validated[key] = [...rawVal];
        break;
      }
    }
  }

  return { ok: true, action, content: validated };
}

export function redactSecretElicitationContent(
  schema: ElicitationFormSchema,
  content: ElicitationResponseContent | null | undefined,
): ElicitationResponseContent | null {
  if (!content) {
    return null;
  }
  const out: Record<string, ElicitationContentValue> = {};
  for (const [key, value] of Object.entries(content)) {
    const prop = schema.properties[key];
    out[key] = prop?.isSecret === true ? REDACTED_SECRET_PLACEHOLDER : value;
  }
  return out;
}

export function responseContainsFreeformInput(
  schema: ElicitationFormSchema,
  content: ElicitationResponseContent | null | undefined,
): boolean {
  if (!content) {
    return false;
  }
  for (const [key, value] of Object.entries(content)) {
    const prop = schema.properties[key];
    if (!prop || !isPropertyFreeform(prop)) {
      continue;
    }
    if (typeof value === "string") {
      if (value.trim().length > 0) {
        return true;
      }
    } else if (value !== undefined) {
      return true;
    }
  }
  return false;
}

export function elicitationRequiresInteractiveReview(
  elicitation:
    | Pick<Elicitation, "hasFreeformField" | "hasSecretField" | "sourceKind" | "trustLevel">
    | null
    | undefined,
): boolean {
  if (!elicitation) {
    return true;
  }
  return (
    elicitation.trustLevel === "untrusted" ||
    elicitation.hasFreeformField ||
    elicitation.hasSecretField ||
    elicitation.sourceKind === "dialog"
  );
}

export function authorizeElicitationResolution(
  input: AuthorizeElicitationResolutionInput,
): ElicitationResolutionAuthResult {
  if (input.scope === "local" || input.scope === "full") {
    return { allowed: true };
  }
  if (input.scope !== "supervisor") {
    return {
      allowed: false,
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      reason: "Unknown remote scope cannot resolve elicitations.",
    };
  }
  if (input.trustLevel === "untrusted") {
    return {
      allowed: false,
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      reason:
        "Supervisor scope cannot answer untrusted elicitations; full or local access is required.",
    };
  }
  if (input.hasSecretField) {
    return {
      allowed: false,
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      reason: "Supervisor scope cannot resolve elicitations containing secret fields.",
    };
  }
  if (input.sourceKind === "dialog") {
    return {
      allowed: false,
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      reason: "Supervisor scope cannot approve model fallback or system dialog elicitations.",
    };
  }
  if (input.action === "accept" && input.containsFreeformInput) {
    return {
      allowed: false,
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      reason: "Supervisor scope cannot submit free-form text or numeric elicitation answers.",
    };
  }
  return { allowed: true };
}
