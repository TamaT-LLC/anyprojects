import type { SharedContextEntryDocName, SharedContextSection } from "@anyprojects/contracts";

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
