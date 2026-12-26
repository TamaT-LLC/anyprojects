import {
  chatTitle,
  type SharedContextEntryDocName,
  type SharedContextSection,
} from "@anyprojects/contracts";

export interface ReplaceContextSectionInput {
  readonly docName: "goal" | "architecture";
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
  readonly expectedVersion: number;
  readonly targetProjectId?: string | undefined;
  readonly isNewSection?: boolean | undefined;
}

export interface AppendContextEntryInput {
  readonly docName: SharedContextEntryDocName;
  readonly title: string;
  readonly body: string;
  readonly targetProjectId?: string | undefined;
}

export interface GoalDraftState {
  readonly editing: boolean;
  readonly heading: string;
  readonly body: string;
}

export interface ArchNewSectionDraftState {
  readonly open: boolean;
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
}

export interface ArchEditSectionDraftState {
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
}

export interface ContextEntryDraftState {
  readonly title: string;
  readonly body: string;
}

export type RuleDestination = "decisions" | "architecture";

/** 会話のメッセージから作るルールの下書き。手入力用のフォームとは分けて保持する。 */
export interface RuleDraftState {
  readonly destination: RuleDestination;
  /** `architecture` で追記する既存セクション。空文字なら新しいセクションを作る。 */
  readonly sectionId: string;
  readonly title: string;
  readonly body: string;
  readonly sourceThreadId: string | null;
}

export const EMPTY_ARCH_NEW_SECTION_DRAFT: ArchNewSectionDraftState = {
  open: false,
  sectionId: "",
  heading: "",
  body: "",
};

export const EMPTY_CONTEXT_ENTRY_DRAFT: ContextEntryDraftState = {
  title: "",
  body: "",
};

export function buildContextEntryDraftKey(
  projectId: string,
  docName: SharedContextEntryDocName,
): string {
  return `${projectId}:${docName}`;
}

export function resolveGoalDraftForProject(
  draft: GoalDraftState | undefined,
  goalSections: readonly SharedContextSection[] | undefined,
): GoalDraftState {
  if (draft) {
    return draft;
  }
  const primary = goalSections?.[0];
  return {
    editing: false,
    heading: primary?.heading ?? "Project Goal",
    body: primary?.body ?? "",
  };
}

export function shouldClearGoalDraftOnAck(
  current: GoalDraftState | undefined,
  submitted: { readonly heading: string; readonly body: string },
): boolean {
  if (!current) {
    return false;
  }
  return current.heading === submitted.heading && current.body === submitted.body;
}

export function shouldClearArchNewSectionDraftOnAck(
  current: ArchNewSectionDraftState | undefined,
  submitted: { readonly sectionId: string; readonly heading: string; readonly body: string },
): boolean {
  if (!current) {
    return false;
  }
  return (
    current.sectionId === submitted.sectionId &&
    current.heading === submitted.heading &&
    current.body === submitted.body
  );
}

export function shouldClearArchEditSectionDraftOnAck(
  current: ArchEditSectionDraftState | undefined,
  submitted: { readonly sectionId: string; readonly heading: string; readonly body: string },
): boolean {
  if (!current) {
    return false;
  }
  return (
    current.sectionId === submitted.sectionId &&
    current.heading === submitted.heading &&
    current.body === submitted.body
  );
}

export function shouldClearContextEntryDraftOnAck(
  current: ContextEntryDraftState | undefined,
  submitted: ContextEntryDraftState,
): boolean {
  if (!current) {
    return false;
  }
  return current.title === submitted.title && current.body === submitted.body;
}

export function isGoalDraftDirty(
  draft: GoalDraftState | undefined,
  canonicalSections: readonly SharedContextSection[] | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  const primary = canonicalSections?.[0];
  const canonicalHeading = primary?.heading ?? "Project Goal";
  const canonicalBody = primary?.body ?? "";
  return draft.heading !== canonicalHeading || draft.body !== canonicalBody;
}

export function isArchNewSectionDraftDirty(draft: ArchNewSectionDraftState | undefined): boolean {
  if (!draft) {
    return false;
  }
  return (
    draft.heading.trim().length > 0 ||
    draft.sectionId.trim().length > 0 ||
    draft.body.trim().length > 0
  );
}

export function isArchEditSectionDraftDirty(
  draft: ArchEditSectionDraftState | undefined,
  canonicalSections: readonly SharedContextSection[] | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  const orig = canonicalSections?.find((s) => s.sectionId === draft.sectionId);
  if (!orig) {
    return draft.heading.trim().length > 0 || draft.body.trim().length > 0;
  }
  return draft.heading !== orig.heading || draft.body !== orig.body;
}

export function isContextEntryDraftDirty(draft: ContextEntryDraftState | undefined): boolean {
  if (!draft) {
    return false;
  }
  return draft.title.trim().length > 0 || draft.body.trim().length > 0;
}

const LEADING_MARKDOWN_RE = /^\s*(?:#{1,6}\s+|>\s*|[*+-]\s+)+/;
const SLUG_NON_ALNUM_RE = /[^a-z0-9]+/g;
const SLUG_TRIM_HYPHEN_RE = /^-|-$/g;

export function isRuleDraftDirty(draft: RuleDraftState | undefined): boolean {
  return !!draft && (draft.title.trim().length > 0 || draft.body.trim().length > 0);
}

/** 入力中の下書きは上書きせず、本文の末尾に追記する。 */
export function mergeRuleDraft(
  current: RuleDraftState | undefined,
  message: { readonly text: string; readonly threadId: string },
): RuleDraftState {
  const text = message.text.trim();
  const title = chatTitle(text.replace(LEADING_MARKDOWN_RE, "") || text);
  if (!current || !isRuleDraftDirty(current)) {
    return {
      destination: current?.destination ?? "decisions",
      sectionId: current?.sectionId ?? "",
      title,
      body: text,
      sourceThreadId: message.threadId,
    };
  }
  const body = current.body.trimEnd();
  // 同じメッセージのボタンを続けて押しても、本文を重複させない。
  const alreadyAdded = body === text || body.endsWith(`\n\n${text}`);
  return {
    ...current,
    title: current.title.trim() ? current.title : title,
    body: alreadyAdded ? current.body : body ? `${body}\n\n${text}` : text,
    sourceThreadId: current.sourceThreadId === message.threadId ? message.threadId : null,
  };
}

export function slugifySectionId(heading: string): string {
  const slug = heading
    .toLowerCase()
    .replace(SLUG_NON_ALNUM_RE, "-")
    .replace(SLUG_TRIM_HYPHEN_RE, "")
    .slice(0, 32);
  return slug.length > 0 ? slug : "section";
}

/** 日本語の見出しは同じ ID になるため、既存セクションを置き換えない ID を選ぶ。 */
export function unusedSectionId(
  heading: string,
  sections: readonly SharedContextSection[],
): string {
  const base = slugifySectionId(heading);
  const used = new Set(sections.map((section) => section.sectionId));
  let id = base;
  for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

export type RuleSubmission =
  | { readonly kind: "entry"; readonly title: string; readonly body: string }
  | {
      readonly kind: "section";
      readonly sectionId: string;
      readonly heading: string;
      readonly body: string;
      readonly expectedVersion: number;
    };

/** 保存できない下書き（未入力、追記先の消失）では `null` を返す。 */
export function resolveRuleSubmission(
  draft: RuleDraftState,
  architecture:
    | { readonly version: number; readonly sections: readonly SharedContextSection[] }
    | undefined,
): RuleSubmission | null {
  const title = draft.title.trim();
  const body = draft.body.trim();
  if (!body) return null;
  if (draft.destination === "decisions") return title ? { kind: "entry", title, body } : null;
  const sections = architecture?.sections ?? [];
  const expectedVersion = architecture?.version ?? 0;
  if (draft.sectionId) {
    const target = sections.find((section) => section.sectionId === draft.sectionId);
    if (!target) return null;
    const existing = target.body.trimEnd();
    return {
      kind: "section",
      sectionId: target.sectionId,
      heading: target.heading,
      body: existing ? `${existing}\n\n${body}` : body,
      expectedVersion,
    };
  }
  return title
    ? {
        kind: "section",
        sectionId: unusedSectionId(title, sections),
        heading: title,
        body,
        expectedVersion,
      }
    : null;
}
