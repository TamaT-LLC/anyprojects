import {
  type Elicitation,
  type ElicitationCompanionRole,
  type ElicitationContentValue,
  type ElicitationEnumOption,
  type ElicitationFormSchema,
  type ElicitationPropertySchema,
  type ElicitationResponseContent,
  type ElicitationStringFormat,
  REDACTED_SECRET_PLACEHOLDER,
  responseContainsFreeformInput,
  validateElicitationResponse,
} from "@anyprojects/contracts";

export interface ElicitationCompanionField {
  readonly key: string;
  readonly role: ElicitationCompanionRole;
  readonly label: string;
  readonly description: string | null;
  readonly minLength: number | null;
  readonly maxLength: number | null;
  readonly required: boolean;
}

interface ElicitationStepBase {
  readonly key: string;
  readonly label: string;
  readonly description: string | null;
  readonly required: boolean;
  readonly isSecret: boolean;
}

export interface ElicitationSingleSelectStep extends ElicitationStepBase {
  readonly kind: "single_select";
  readonly options: readonly ElicitationEnumOption[];
  readonly defaultValue: string | null;
  readonly companion: ElicitationCompanionField | null;
}

export interface ElicitationMultiSelectStep extends ElicitationStepBase {
  readonly kind: "multi_select";
  readonly options: readonly ElicitationEnumOption[];
  readonly minItems: number | null;
  readonly maxItems: number | null;
  readonly defaultValues: readonly string[];
  readonly companion: ElicitationCompanionField | null;
}

export interface ElicitationTextStep extends ElicitationStepBase {
  readonly kind: "text";
  readonly format: ElicitationStringFormat | null;
  readonly minLength: number | null;
  readonly maxLength: number | null;
  readonly pattern: string | null;
  readonly defaultValue: string;
}

export interface ElicitationNumberStep extends ElicitationStepBase {
  readonly kind: "number";
  readonly integer: boolean;
  readonly minimum: number | null;
  readonly maximum: number | null;
  readonly defaultValue: string;
}

export interface ElicitationBooleanStep extends ElicitationStepBase {
  readonly kind: "boolean";
  readonly defaultValue: boolean;
}

export type ElicitationQuestionStep =
  | ElicitationSingleSelectStep
  | ElicitationMultiSelectStep
  | ElicitationTextStep
  | ElicitationNumberStep
  | ElicitationBooleanStep;

export interface ElicitationDraftState {
  readonly singleByKey: Readonly<Record<string, string>>;
  readonly multiByKey: Readonly<Record<string, readonly string[]>>;
  readonly textByKey: Readonly<Record<string, string>>;
  readonly numberByKey: Readonly<Record<string, string>>;
  readonly booleanByKey: Readonly<Record<string, boolean>>;
  readonly useCustomByKey: Readonly<Record<string, boolean>>;
  readonly companionTextByKey: Readonly<Record<string, string>>;
  readonly activeStepIndex: number;
}

export interface BuiltElicitationPayload {
  readonly valid: boolean;
  readonly content: ElicitationResponseContent;
  readonly errorsByStepKey: Readonly<Record<string, string>>;
  readonly summaryError: string | null;
  readonly containsFreeform: boolean;
}

export interface SettledElicitationAnswerRow {
  readonly key: string;
  readonly label: string;
  readonly valueText: string;
  readonly isRedacted: boolean;
}

export interface SettledElicitationSummary {
  readonly statusLabel: string;
  readonly statusTone: "emerald" | "zinc" | "amber" | "rose";
  readonly deliveryNotice: string | null;
  readonly rows: readonly SettledElicitationAnswerRow[];
}

function humanizePropertyKey(key: string): string {
  const claudeMatch = /^question_(\d+)$/.exec(key);
  if (claudeMatch) {
    return `Question ${Number(claudeMatch[1]) + 1}`;
  }
  const cleaned = key.replace(/[_-]+/g, " ").trim();
  if (!cleaned) {
    return key;
  }
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function normalizeChoiceOptions(prop: ElicitationPropertySchema): readonly ElicitationEnumOption[] {
  if (prop.type === "string") {
    if (prop.oneOf && prop.oneOf.length > 0) {
      return prop.oneOf;
    }
    if (prop.enum && prop.enum.length > 0) {
      return prop.enum.map((val) => ({ const: val, title: val }));
    }
    return [];
  }
  if (prop.type === "array") {
    if ("anyOf" in prop.items) {
      return prop.items.anyOf;
    }
    return prop.items.enum.map((val) => ({ const: val, title: val }));
  }
  return [];
}

function isChoiceProperty(prop: ElicitationPropertySchema | undefined): boolean {
  if (!prop) {
    return false;
  }
  if (prop.type === "array") {
    return true;
  }
  return prop.type === "string" && Boolean((prop.oneOf && prop.oneOf.length > 0) || prop.enum);
}

export function buildElicitationSteps(
  schema: ElicitationFormSchema,
): readonly ElicitationQuestionStep[] {
  const requiredSet = new Set(schema.required ?? []);
  const entries = Object.entries(schema.properties);
  const companionsByParent = new Map<string, ElicitationCompanionField>();
  const consumedCompanionKeys = new Set<string>();

  for (const [key, prop] of entries) {
    if (
      prop.type === "string" &&
      prop.isSecret !== true &&
      !prop.oneOf &&
      !prop.enum &&
      prop.companionOf &&
      prop.companionRole &&
      !companionsByParent.has(prop.companionOf) &&
      isChoiceProperty(schema.properties[prop.companionOf])
    ) {
      companionsByParent.set(prop.companionOf, {
        key,
        role: prop.companionRole,
        label:
          prop.title?.trim() ||
          (prop.companionRole === "custom_answer" ? "Other" : "Additional note"),
        description: prop.description?.trim() || null,
        minLength: prop.minLength ?? null,
        maxLength: prop.maxLength ?? null,
        required: requiredSet.has(key),
      });
      consumedCompanionKeys.add(key);
    }
  }

  const steps: ElicitationQuestionStep[] = [];
  for (const [key, prop] of entries) {
    if (consumedCompanionKeys.has(key)) {
      continue;
    }
    const label = prop.title?.trim() || humanizePropertyKey(key);
    const description = prop.description?.trim() || null;
    const required = requiredSet.has(key);
    const isSecret = prop.isSecret === true;

    if (prop.type === "string" && ((prop.oneOf && prop.oneOf.length > 0) || prop.enum)) {
      const options = normalizeChoiceOptions(prop);
      const companion = companionsByParent.get(key) ?? null;
      steps.push({
        kind: "single_select",
        key,
        label,
        description,
        // Claude AskUserQuestion omits `required` on `question_<i>` so `question_<i>_custom` can substitute.
        required: required || companion?.role === "custom_answer",
        isSecret,
        options,
        defaultValue: typeof prop.default === "string" ? prop.default : null,
        companion,
      });
      continue;
    }

    if (prop.type === "array") {
      const options = normalizeChoiceOptions(prop);
      const companion = companionsByParent.get(key) ?? null;
      steps.push({
        kind: "multi_select",
        key,
        label,
        description,
        required: required || companion?.role === "custom_answer",
        isSecret,
        options,
        minItems: prop.minItems ?? null,
        maxItems: prop.maxItems ?? null,
        defaultValues: Array.isArray(prop.default) ? [...prop.default] : [],
        companion,
      });
      continue;
    }

    if (prop.type === "string") {
      const initial =
        typeof prop.default === "string" &&
        (!isSecret || prop.default !== REDACTED_SECRET_PLACEHOLDER)
          ? prop.default
          : "";
      steps.push({
        kind: "text",
        key,
        label,
        description,
        required,
        isSecret,
        format: prop.format ?? null,
        minLength: prop.minLength ?? null,
        maxLength: prop.maxLength ?? null,
        pattern: prop.pattern ?? null,
        defaultValue: initial,
      });
      continue;
    }

    if (prop.type === "number" || prop.type === "integer") {
      steps.push({
        kind: "number",
        key,
        label,
        description,
        required,
        isSecret,
        integer: prop.type === "integer",
        minimum: prop.minimum ?? null,
        maximum: prop.maximum ?? null,
        defaultValue: typeof prop.default === "number" ? String(prop.default) : "",
      });
      continue;
    }

    if (prop.type === "boolean") {
      steps.push({
        kind: "boolean",
        key,
        label,
        description,
        required,
        isSecret,
        defaultValue: typeof prop.default === "boolean" ? prop.default : false,
      });
    }
  }

  return steps;
}

export function createInitialElicitationDraft(
  steps: readonly ElicitationQuestionStep[],
): ElicitationDraftState {
  const singleByKey: Record<string, string> = {};
  const multiByKey: Record<string, readonly string[]> = {};
  const textByKey: Record<string, string> = {};
  const numberByKey: Record<string, string> = {};
  const booleanByKey: Record<string, boolean> = {};

  for (const step of steps) {
    switch (step.kind) {
      case "single_select":
        if (step.defaultValue !== null) {
          singleByKey[step.key] = step.defaultValue;
        }
        break;
      case "multi_select":
        if (step.defaultValues.length > 0) {
          multiByKey[step.key] = [...step.defaultValues];
        }
        break;
      case "text":
        if (step.defaultValue.length > 0) {
          textByKey[step.key] = step.defaultValue;
        }
        break;
      case "number":
        if (step.defaultValue.length > 0) {
          numberByKey[step.key] = step.defaultValue;
        }
        break;
      case "boolean":
        booleanByKey[step.key] = step.defaultValue;
        break;
    }
  }

  return {
    singleByKey,
    multiByKey,
    textByKey,
    numberByKey,
    booleanByKey,
    useCustomByKey: {},
    companionTextByKey: {},
    activeStepIndex: 0,
  };
}

export function isElicitationStepAnswered(
  step: ElicitationQuestionStep,
  draft: ElicitationDraftState,
): boolean {
  switch (step.kind) {
    case "single_select": {
      if (step.companion?.role === "custom_answer" && draft.useCustomByKey[step.key]) {
        return (draft.companionTextByKey[step.key] ?? "").trim().length > 0;
      }
      return Boolean(draft.singleByKey[step.key]);
    }
    case "multi_select": {
      const selected = draft.multiByKey[step.key] ?? [];
      if (
        step.companion?.role === "custom_answer" &&
        draft.useCustomByKey[step.key] &&
        (draft.companionTextByKey[step.key] ?? "").trim().length > 0
      ) {
        return true;
      }
      return selected.length > 0;
    }
    case "text":
      return (draft.textByKey[step.key] ?? "").trim().length > 0;
    case "number":
      return (draft.numberByKey[step.key] ?? "").trim().length > 0;
    case "boolean":
      return draft.booleanByKey[step.key] !== undefined;
  }
}

export function buildElicitationAcceptPayload(
  schema: ElicitationFormSchema,
  steps: readonly ElicitationQuestionStep[],
  draft: ElicitationDraftState,
): BuiltElicitationPayload {
  const schemaRequired = new Set(schema.required ?? []);
  const content: Record<string, ElicitationContentValue> = {};
  const errorsByStepKey: Record<string, string> = {};

  for (const step of steps) {
    switch (step.kind) {
      case "single_select": {
        const useCustom =
          step.companion?.role === "custom_answer" && draft.useCustomByKey[step.key] === true;
        const companionRaw = draft.companionTextByKey[step.key] ?? "";
        const companionTrimmed = companionRaw.trim();
        const selected = draft.singleByKey[step.key] ?? "";

        if (useCustom && step.companion) {
          if (companionTrimmed.length === 0) {
            errorsByStepKey[step.key] = "Enter a custom answer or select an option.";
          } else {
            content[step.companion.key] = companionTrimmed;
            if (schemaRequired.has(step.key) && selected) {
              content[step.key] = selected;
            }
          }
        } else {
          if (selected) {
            content[step.key] = selected;
          } else if (step.required) {
            errorsByStepKey[step.key] = "Select an option.";
          }
          if (step.companion?.role === "user_note") {
            if (companionTrimmed.length > 0) {
              content[step.companion.key] = companionTrimmed;
            } else if (step.companion.required) {
              errorsByStepKey[step.key] = "An additional note is required.";
            }
          }
        }
        break;
      }

      case "multi_select": {
        const selected = draft.multiByKey[step.key] ?? [];
        const useCustom =
          step.companion?.role === "custom_answer" && draft.useCustomByKey[step.key] === true;
        const companionTrimmed = (draft.companionTextByKey[step.key] ?? "").trim();

        if (selected.length > 0 || schemaRequired.has(step.key)) {
          content[step.key] = [...selected];
        }
        if (step.companion) {
          if (
            (step.companion.role === "custom_answer" && useCustom && companionTrimmed.length > 0) ||
            (step.companion.role === "user_note" && companionTrimmed.length > 0)
          ) {
            content[step.companion.key] = companionTrimmed;
          } else if (step.companion.role === "custom_answer" && useCustom) {
            errorsByStepKey[step.key] = "Enter a custom option or uncheck Other.";
          } else if (step.companion.required) {
            errorsByStepKey[step.key] = "An additional note is required.";
          }
        }
        if (!errorsByStepKey[step.key]) {
          if (
            step.minItems !== null &&
            (selected.length > 0 || step.required) &&
            selected.length < step.minItems
          ) {
            errorsByStepKey[step.key] = `Select at least ${step.minItems} ${
              step.minItems === 1 ? "option" : "options"
            }.`;
          } else if (step.maxItems !== null && selected.length > step.maxItems) {
            errorsByStepKey[step.key] = `Select at most ${step.maxItems} ${
              step.maxItems === 1 ? "option" : "options"
            }.`;
          } else if (
            step.required &&
            selected.length === 0 &&
            !(useCustom && companionTrimmed.length > 0)
          ) {
            errorsByStepKey[step.key] = "Select at least one option.";
          }
        }
        break;
      }

      case "text": {
        const raw = draft.textByKey[step.key] ?? "";
        if (raw.length === 0) {
          if (step.required) {
            errorsByStepKey[step.key] = "This field is required.";
          }
          break;
        }
        if (step.minLength !== null && raw.length < step.minLength) {
          errorsByStepKey[step.key] = `Must be at least ${step.minLength} characters.`;
          break;
        }
        if (step.maxLength !== null && raw.length > step.maxLength) {
          errorsByStepKey[step.key] = `Must be at most ${step.maxLength} characters.`;
          break;
        }
        if (step.pattern !== null && !new RegExp(step.pattern, "u").test(raw)) {
          errorsByStepKey[step.key] = "Does not match the required format.";
          break;
        }
        content[step.key] = raw;
        break;
      }

      case "number": {
        const raw = (draft.numberByKey[step.key] ?? "").trim();
        if (raw.length === 0) {
          if (step.required) {
            errorsByStepKey[step.key] = "Enter a number.";
          }
          break;
        }
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) {
          errorsByStepKey[step.key] = "Enter a valid number.";
          break;
        }
        if (step.integer && !Number.isInteger(parsed)) {
          errorsByStepKey[step.key] = "Enter a whole integer.";
          break;
        }
        if (step.minimum !== null && parsed < step.minimum) {
          errorsByStepKey[step.key] = `Must be at least ${step.minimum}.`;
          break;
        }
        if (step.maximum !== null && parsed > step.maximum) {
          errorsByStepKey[step.key] = `Must be at most ${step.maximum}.`;
          break;
        }
        content[step.key] = parsed;
        break;
      }

      case "boolean": {
        const val = draft.booleanByKey[step.key] ?? step.defaultValue;
        content[step.key] = val;
        break;
      }
    }
  }

  const containsFreeform = responseContainsFreeformInput(schema, content);
  const stepErrorKeys = Object.keys(errorsByStepKey);
  if (stepErrorKeys.length > 0) {
    const firstKey = stepErrorKeys[0];
    return {
      valid: false,
      content,
      errorsByStepKey,
      summaryError: firstKey ? (errorsByStepKey[firstKey] ?? null) : null,
      containsFreeform,
    };
  }

  const schemaValidation = validateElicitationResponse(schema, "accept", content);
  if (!schemaValidation.ok) {
    return {
      valid: false,
      content,
      errorsByStepKey,
      summaryError: schemaValidation.reason,
      containsFreeform,
    };
  }

  return {
    valid: true,
    content: schemaValidation.content ?? content,
    errorsByStepKey,
    summaryError: null,
    containsFreeform,
  };
}

function resolveOptionTitle(prop: ElicitationPropertySchema | undefined, rawValue: string): string {
  if (!prop) {
    return rawValue;
  }
  const options = normalizeChoiceOptions(prop);
  const found = options.find((opt) => opt.const === rawValue);
  return found ? found.title : rawValue;
}

export function formatSettledElicitationSummary(
  elicitation: Elicitation,
): SettledElicitationSummary {
  let statusLabel: string;
  let statusTone: SettledElicitationSummary["statusTone"];
  switch (elicitation.status) {
    case "accepted":
      statusLabel = "Answered";
      statusTone = "emerald";
      break;
    case "declined":
      statusLabel = "Skipped";
      statusTone = "zinc";
      break;
    case "cancelled":
      statusLabel = "Cancelled";
      statusTone = "amber";
      break;
    case "expired":
      statusLabel = "Expired";
      statusTone = "amber";
      break;
    case "pending":
      statusLabel = "Pending";
      statusTone = "amber";
      break;
  }

  let deliveryNotice: string | null = null;
  if (elicitation.deliveryStatus === "failed") {
    statusTone = "rose";
    deliveryNotice = "Agent closed the request before this response could be delivered.";
  } else if (elicitation.deliveryStatus === "unconfirmed") {
    statusTone = "amber";
    deliveryNotice =
      "Daemon restarted before delivery was confirmed; response was not resent automatically.";
  }

  const rows: SettledElicitationAnswerRow[] = [];
  if (elicitation.status === "accepted" && elicitation.responseContent) {
    for (const [key, value] of Object.entries(elicitation.responseContent)) {
      const prop = elicitation.requestedSchema.properties[key];
      const label = prop?.title?.trim() || humanizePropertyKey(key);
      const isSecret = prop?.isSecret === true || value === REDACTED_SECRET_PLACEHOLDER;
      let valueText: string;
      if (isSecret) {
        valueText = REDACTED_SECRET_PLACEHOLDER;
      } else if (Array.isArray(value)) {
        valueText = value.map((item) => resolveOptionTitle(prop, String(item))).join(", ");
      } else if (typeof value === "boolean") {
        valueText = value ? "Yes" : "No";
      } else if (typeof value === "string") {
        valueText = resolveOptionTitle(prop, value);
      } else {
        valueText = String(value);
      }
      rows.push({
        key,
        label,
        valueText,
        isRedacted: isSecret,
      });
    }
  }

  return {
    statusLabel,
    statusTone,
    deliveryNotice,
    rows,
  };
}

/**
 * Ephemeral RAM-only draft store keyed by `elicitationId`.
 * Never touches `localStorage`, `sessionStorage`, or IndexedDB (`INV-ELC-002`).
 */
export interface ElicitationDraftManager {
  get(elicitationId: string, steps: readonly ElicitationQuestionStep[]): ElicitationDraftState;
  set(elicitationId: string, next: ElicitationDraftState): void;
  purge(elicitationId: string): void;
  retainOnly(activePendingIds: ReadonlySet<string>): void;
  clearAll(): void;
  size(): number;
}

// 初期値やステップ移動は未送信入力に含めない。空に戻した入力も未変更として扱う。
function hasDraftInput(initial: ElicitationDraftState, draft: ElicitationDraftState) {
  for (const field of [
    "singleByKey",
    "textByKey",
    "numberByKey",
    "companionTextByKey",
    "booleanByKey",
    "useCustomByKey",
    "multiByKey",
  ] as const) {
    const before = initial[field];
    const after = draft[field];
    if (before === after) continue;
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (field === "multiByKey") {
        const a = initial.multiByKey[key] ?? [];
        const b = draft.multiByKey[key] ?? [];
        if (a.length !== b.length || a.some((value) => !b.includes(value))) return true;
      } else {
        const empty = field === "booleanByKey" || field === "useCustomByKey" ? false : "";
        if ((before[key] ?? empty) !== (after[key] ?? empty)) return true;
      }
    }
  }
  return false;
}

export function createElicitationDraftManager(
  onInputChange?: (dirty: boolean) => void,
): ElicitationDraftManager {
  const drafts = new Map<
    string,
    { initial: ElicitationDraftState; current: ElicitationDraftState }
  >();
  const dirtyIds = new Set<string>();
  const purge = (id: string) => {
    drafts.delete(id);
    if (dirtyIds.delete(id)) onInputChange?.(dirtyIds.size > 0);
  };
  return {
    get(elicitationId, steps) {
      const existing = drafts.get(elicitationId);
      if (existing) {
        return existing.current;
      }
      const initial = createInitialElicitationDraft(steps);
      drafts.set(elicitationId, { initial, current: initial });
      return initial;
    },
    set(elicitationId, next) {
      const initial = drafts.get(elicitationId)?.initial ?? createInitialElicitationDraft([]);
      drafts.set(elicitationId, { initial, current: next });
      if (hasDraftInput(initial, next)) dirtyIds.add(elicitationId);
      else dirtyIds.delete(elicitationId);
      onInputChange?.(dirtyIds.size > 0);
    },
    purge,
    retainOnly(activePendingIds) {
      for (const id of Array.from(drafts.keys())) {
        if (!activePendingIds.has(id)) {
          purge(id);
        }
      }
    },
    clearAll() {
      drafts.clear();
      dirtyIds.clear();
      onInputChange?.(false);
    },
    size() {
      return drafts.size;
    },
  };
}
