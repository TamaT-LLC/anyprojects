import { utf8ByteLength } from "./daemon.js";
import {
  type ElicitationContentValue,
  type ElicitationFormSchema,
  type ElicitationResponseContent,
  MAX_ELICITATION_PROPERTIES,
  MAX_ELICITATION_RESPONSE_BYTES,
  MAX_ELICITATION_SCHEMA_BYTES,
  normalizeElicitationFormSchema,
  validateElicitationResponse,
} from "./elicitation.js";

export interface SurfaceSubmission {
  readonly surfaceId: string;
  readonly revision: number;
  readonly values: ElicitationResponseContent;
  readonly resubmit?: boolean;
}

export interface SurfaceDraft {
  readonly baseRevision: number;
  readonly draftVersion: number;
  readonly values: ElicitationResponseContent;
}
export interface SurfaceTarget {
  readonly projectId: string;
  readonly threadId: string;
  readonly surfaceId: string;
}
export type SurfaceDraftRequest = SurfaceTarget & { readonly requestId: string } & (
    | { readonly t: "requestSurfaceDraft" }
    | {
        readonly t: "saveSurfaceDraft";
        readonly baseRevision: number;
        readonly expectedDraftVersion: number;
        readonly values: ElicitationResponseContent;
      }
  );
export type SurfaceDraftReply = { readonly t: "surfaceDraft"; readonly requestId: string } & (
  | { readonly ok: true; readonly draft: SurfaceDraft }
  | { readonly ok: false; readonly code: "CONFLICT"; readonly draft: SurfaceDraft }
  | { readonly ok: false; readonly code: "NOT_FOUND" | "FORBIDDEN" | "INVALID_STATE" }
);

export function isSurfaceId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(id);
}

export function normalizeSurfaceFields(fieldsJson: unknown): ElicitationFormSchema {
  if (typeof fieldsJson !== "string" || utf8ByteLength(fieldsJson) > MAX_ELICITATION_SCHEMA_BYTES)
    throw new Error("fieldsJson は 64 KiB 以内の JSON 文字列にしてください");
  let raw: unknown;
  try {
    raw = JSON.parse(fieldsJson);
  } catch {
    throw new Error("fieldsJson が不正です");
  }
  const result = normalizeElicitationFormSchema(raw);
  if (!result.ok) throw new Error(result.reason);
  if (result.hasSecretField) throw new Error("機密フィールドは使用できません");
  return result.schema;
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}
function withinBytes(value: unknown, max: number) {
  try {
    return utf8ByteLength(JSON.stringify(value)) <= max;
  } catch {
    return false;
  }
}

export const SURFACE_MESSAGE_MAX_BYTES = 64 * 1024;
// 復元時の state は draft より大きい。UUID、最長の連番、長い方の真偽値を
// 予約し、空の values の 2 バイトは値の予算に戻す。
const stateHeaderBytes =
  utf8ByteLength(
    JSON.stringify({
      v: 1,
      type: "state",
      token: "00000000-0000-0000-0000-000000000000",
      seq: Number.MAX_SAFE_INTEGER,
      readOnly: false,
      values: {},
    } satisfies SurfaceMessage),
  ) - 2;
export const SURFACE_VALUES_MAX_BYTES = Math.min(
  MAX_ELICITATION_RESPONSE_BYTES,
  SURFACE_MESSAGE_MAX_BYTES - stateHeaderBytes,
);

// 入力途中の未記入や制約未達は保存し、確定と版の引き継ぎでは全制約を検査する。
export function isSurfaceValues(
  values: unknown,
  schema?: ElicitationFormSchema,
): values is ElicitationResponseContent {
  if (
    !record(values) ||
    Object.keys(values).length > MAX_ELICITATION_PROPERTIES ||
    !withinBytes(values, SURFACE_VALUES_MAX_BYTES)
  )
    return false;
  return Object.entries(values).every(([id, v]) => {
    const type =
      Array.isArray(v) && v.every((e) => typeof e === "string")
        ? "array"
        : typeof v === "string" ||
            typeof v === "boolean" ||
            (typeof v === "number" && Number.isFinite(v))
          ? typeof v
          : null;
    if (!type || !id || id.length > 128 || ["__proto__", "constructor", "prototype"].includes(id))
      return false;
    if (!schema) return true;
    const field = Object.hasOwn(schema.properties, id) ? schema.properties[id] : undefined;
    return (
      !!field &&
      !field.isSecret &&
      (field.type === type ||
        (field.type === "integer" && type === "number" && Number.isInteger(v)))
    );
  });
}

export function isSurfaceSubmission(value: unknown): value is SurfaceSubmission {
  return (
    record(value) &&
    isSurfaceId(value["surfaceId"]) &&
    Number.isSafeInteger(value["revision"]) &&
    Number(value["revision"]) > 0 &&
    (value["resubmit"] === undefined || typeof value["resubmit"] === "boolean") &&
    isSurfaceValues(value["values"])
  );
}

export function carryCompatibleSurfaceValues(
  oldSchema: ElicitationFormSchema,
  newSchema: ElicitationFormSchema,
  oldValues: ElicitationResponseContent,
): ElicitationResponseContent {
  const values: Record<string, ElicitationContentValue> = {};
  for (const [id, field] of Object.entries(newSchema.properties)) {
    if (field.isSecret) continue;
    const old = oldSchema.properties[id];
    const candidates = [
      old?.type === field.type && !old.isSecret && Object.hasOwn(oldValues, id)
        ? oldValues[id]
        : undefined,
      field.default,
    ];
    for (const v of candidates) {
      if (v == null) continue;
      const checked = validateElicitationResponse(
        { type: "object", properties: { [id]: field }, required: [id] },
        "accept",
        { [id]: v },
      );
      if (checked.ok && withinBytes({ ...values, [id]: v }, SURFACE_VALUES_MAX_BYTES)) {
        values[id] = v;
        break;
      }
    }
  }
  return values;
}

export function formatSurfaceSubmissionPrompt(
  input: SurfaceSubmission & { readonly title: string; readonly schema: ElicitationFormSchema },
): string {
  const { surfaceId, revision, title, schema, values } = input;
  const fields = Object.entries(schema.properties)
    .filter(([id]) => Object.hasOwn(values, id))
    .map(([id, field]) => ({ id, label: field.title || id, value: values[id] }));
  return `Interactive surface submission\n${JSON.stringify({ surfaceId, revision, title, fields })}`;
}

export const SURFACE_MESSAGES_PER_SECOND = 30;
export type SurfaceMessage = { readonly v: 1; readonly token: string; readonly seq: number } & (
  | { readonly type: "ready"; readonly flushSeq?: number }
  | { readonly type: "requestSubmit" }
  | { readonly type: "draft"; readonly values: ElicitationResponseContent }
  | {
      readonly type: "state";
      readonly values: ElicitationResponseContent;
      readonly readOnly: boolean;
    }
  | { readonly type: "resize"; readonly height: number }
);

export function createSurfaceReceiver(token: string, onInvalidDraft?: () => void) {
  let seq = 0;
  // 高さの変化が入力や確認要求の受信枠を消費しないようにする。
  const resizeArrivals: number[] = [];
  const inputArrivals: number[] = [];
  return (data: unknown, now: number): SurfaceMessage | null => {
    if (
      !record(data) ||
      data["v"] !== 1 ||
      data["token"] !== token ||
      !token ||
      !Number.isSafeInteger(data["seq"]) ||
      Number(data["seq"]) <= seq ||
      !Number.isFinite(now)
    )
      return null;
    const type = data["type"];
    const arrivals = type === "resize" ? resizeArrivals : inputArrivals;
    const reject = () => {
      if (type === "draft") {
        // 正しい世代・順序の入力が無効なら、直前の有効値を確認に使わせない。
        seq = Number(data["seq"]);
        onInvalidDraft?.();
      }
      return null;
    };
    while (arrivals.length && now - (arrivals[0] ?? now) >= 1000) arrivals.shift();
    if (arrivals.length >= SURFACE_MESSAGES_PER_SECOND) return reject();
    arrivals.push(now);
    const keys = ["v", "type", "token", "seq"];
    switch (type) {
      case "ready":
        if (data["flushSeq"] !== undefined) {
          if (!Number.isSafeInteger(data["flushSeq"]) || Number(data["flushSeq"]) <= 0) return null;
          keys.push("flushSeq");
        }
        break;
      case "requestSubmit":
        break;
      case "resize":
        if (!Number.isFinite(data["height"])) return null;
        keys.push("height");
        break;
      case "state":
      case "draft":
        if (type === "state") {
          if (typeof data["readOnly"] !== "boolean") return null;
          keys.push("readOnly");
        }
        if (!isSurfaceValues(data["values"])) return reject();
        keys.push("values");
        break;
      default:
        return null;
    }
    if (
      Object.keys(data).some((k) => !keys.includes(k)) ||
      !withinBytes(data, SURFACE_MESSAGE_MAX_BYTES)
    )
      return reject();
    seq = Number(data["seq"]);
    return data as SurfaceMessage;
  };
}
