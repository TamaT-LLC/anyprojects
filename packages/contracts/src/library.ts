/** Worker の実行状態とは独立した、サイドバーでの表示状態。未設定は初期状態。 */
export interface LibraryState {
  readonly status: "active" | "archived" | "trashed";
  readonly changedAt: number;
  readonly version: number;
}

export type LibraryTarget =
  | { readonly kind: "repo_group"; readonly repoGroupId: string }
  | { readonly kind: "project" }
  | { readonly kind: "arena"; readonly arenaGroupId: string }
  | { readonly kind: "worker"; readonly threadId: string }
  | { readonly kind: "chat"; readonly threadId: string };

export type LibraryAction =
  | { readonly kind: "rename"; readonly name: string }
  | { readonly kind: "archive" }
  | { readonly kind: "trash"; readonly chats?: "keep" | "trash" }
  | { readonly kind: "delete" }
  | { readonly kind: "restore" };

export interface LibraryItem {
  /** グループの表示状態は repoGroups に含める。 */
  readonly target: Exclude<LibraryTarget, { kind: "repo_group" }>;
  readonly projectId: string;
  readonly name: string;
  readonly library: LibraryState;
}

export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const LIBRARY_NAME_MAX_LENGTH = 160;

export function isHidden(item: { readonly library?: LibraryState } | undefined): boolean {
  return item?.library?.status === "archived" || item?.library?.status === "trashed";
}

export function isTrashExpired(state: LibraryState, now: number): boolean {
  return state.status === "trashed" && now >= state.changedAt + TRASH_RETENTION_MS;
}
