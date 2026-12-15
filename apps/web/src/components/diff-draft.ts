import type { DiffFileStatus } from "@anyprojects/contracts";

export interface PullRequestDraftState {
  readonly title: string;
  readonly body: string;
  readonly baseBranch: string;
  readonly draft: boolean;
}

export interface CreatePullRequestFormInput {
  readonly title: string;
  readonly body: string;
  readonly baseBranch?: string;
  readonly draft: boolean;
  readonly targetProjectId?: string;
  readonly targetThreadId?: string;
}

export function buildPullRequestDraftKey(projectId: string, threadId: string): string {
  return `${projectId}:${threadId}`;
}

export function shouldClearPrDraftOnAck(
  current: PullRequestDraftState | undefined,
  submitted: PullRequestDraftState,
): boolean {
  if (!current) {
    return false;
  }
  return (
    current.title === submitted.title &&
    current.body === submitted.body &&
    current.baseBranch === submitted.baseBranch &&
    current.draft === submitted.draft
  );
}

export function isPrDraftDirty(
  draft: PullRequestDraftState | undefined,
  defaultBaseBranch: string,
): boolean {
  if (!draft) {
    return false;
  }
  const baseTrimmed = draft.baseBranch.trim();
  const baseChanged = baseTrimmed.length > 0 && baseTrimmed !== defaultBaseBranch;
  return (
    draft.title.trim().length > 0 ||
    draft.body.trim().length > 0 ||
    baseChanged ||
    draft.draft === true
  );
}

const STATUS_BADGE_STYLES: Record<
  DiffFileStatus,
  { readonly label: string; readonly cls: string }
> = {
  added: {
    label: "A",
    cls: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
  },
  deleted: {
    label: "D",
    cls: "border-rose-500/40 bg-rose-500/15 text-rose-300",
  },
  renamed: {
    label: "R",
    cls: "border-sky-500/40 bg-sky-500/15 text-sky-300",
  },
  modified: {
    label: "M",
    cls: "border-amber-500/40 bg-amber-500/15 text-amber-300",
  },
};

export function statusBadgeStyle(status: DiffFileStatus): { label: string; cls: string } {
  return STATUS_BADGE_STYLES[status] ?? STATUS_BADGE_STYLES.modified;
}
