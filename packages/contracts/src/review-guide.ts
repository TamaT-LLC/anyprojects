import type { UiLocale } from "./i18n.js";

export interface GenerateReviewGuide {
  readonly type: "GenerateReviewGuide";
  readonly projectId: string;
  readonly threadId: string;
  readonly repoId: string;
  readonly prUrl: string;
  readonly model?: string;
  readonly locale: UiLocale;
}

export type ReviewGuideError =
  | "auth_required"
  | "engine_unavailable"
  | "engine_version_unverified"
  | "diff_unavailable"
  | "invalid_output"
  | "tool_attempted"
  | "timeout"
  | "engine_error";
export interface ReviewGuideRevision {
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly baseRefName: string;
}
export interface ReviewGuideFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly kind: "added" | "deleted" | "modified" | "renamed" | "type_changed";
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}
export interface ReviewGuideOutline extends ReviewGuideRevision {
  readonly files: readonly ReviewGuideFile[];
  readonly countMismatch: boolean;
}
export interface ReviewGuideRef {
  readonly id: string;
  readonly path: string;
  readonly note: string;
  readonly hunk?: number;
  readonly side?: "old" | "new";
  readonly line?: number;
}
export interface ReviewGuide {
  readonly purpose: string;
  readonly steps: readonly {
    readonly title: string;
    readonly reason: string;
    readonly refs: readonly ReviewGuideRef[];
  }[];
  readonly humanDecisions: readonly string[];
  readonly testFocus: readonly string[];
  readonly unreferenced: readonly {
    readonly path: string;
    readonly reason: "not_mentioned" | "not_sent" | "patch_unavailable";
  }[];
}
export interface ReviewGuideState {
  readonly guide:
    | (ReviewGuideRevision & {
        readonly content: ReviewGuide;
        readonly attemptId: string;
        readonly generatedAt: number;
      })
    | null;
  readonly attempt: {
    readonly id: string;
    readonly status: "generating" | "failed" | "interrupted";
    readonly error: ReviewGuideError | null;
    readonly startedAt: number;
  } | null;
}
export interface ReviewGuideResult extends ReviewGuideState {
  readonly freshness: "current" | "stale" | "unknown";
  readonly outline: ReviewGuideOutline | null;
}
interface ReviewGuideAddress {
  readonly repoId: string;
  readonly prUrl: string;
}
export type ReviewGuideRequest = ReviewGuideAddress & { readonly requestId?: string } & (
    | { readonly t: "requestReviewGuide"; readonly refresh?: boolean }
    | { readonly t: "requestReviewGuideFile"; readonly path: string }
  );
export type ReviewGuideFrame =
  | (ReviewGuideAddress & { readonly t: "reviewGuide.changed"; readonly projectId: string })
  | (ReviewGuideAddress & { readonly requestId?: string } & (
        | { readonly t: "reviewGuide"; readonly result: ReviewGuideResult | null }
        | {
            readonly t: "reviewGuideFile";
            readonly path: string;
            readonly result:
              | (ReviewGuideRevision & { readonly patch: string; readonly truncated: boolean })
              | null;
          }
      ));
