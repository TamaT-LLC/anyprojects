import { isPathSegmentName } from "./windows-path.js";

export const PERMISSION_ESCALATION_CODES = [
  /** 割り当てられていない接続フォルダ（`kind: "folder"`）に触れる。 */
  "unassigned_local_folder",
  /** 対象が割り当て先の外にある、または中に収まると確認できない。 */
  "outside_worktree",
  /** `auto_worktree` の実行要求が、作業領域内の安全なコマンドと確認できない。 */
  "auto_worktree_rejected",
  "privileged_command",
  "untrusted_turn",
  /** 現在の権限モードが、この種類の操作を自動許可の対象にしていない。 */
  "standard_mode",
  /** MCP の接続先が矛盾している、または引数を解釈できない。 */
  "mcp_validation_required",
] as const;
export type PermissionEscalationCode = (typeof PERMISSION_ESCALATION_CODES)[number];

/** 自動許可せず人間に承認を求めた理由。`supervisor` にも届くため、絶対パスを含めない。 */
export interface PermissionEscalationReason {
  readonly code: PermissionEscalationCode;
  /** `unassigned_local_folder` の対象フォルダ。 */
  readonly folderRepoId?: string;
  /** 表示用のフォルダ名（パスの末尾のみ）。 */
  readonly folderName?: string;
}

/**
 * 保存済みの値や外部の値を読む。未知のコードや壊れた値は、理由の記録がないものとして扱う。
 * パスになりうる `folderName` は捨て、絶対パスを配信しない。
 */
export function parsePermissionEscalationReason(value: unknown): PermissionEscalationReason | null {
  if (typeof value !== "object" || value === null) return null;
  const { code, folderRepoId, folderName } = value as Record<string, unknown>;
  const known = PERMISSION_ESCALATION_CODES.find((item) => item === code);
  if (!known) return null;
  return {
    code: known,
    ...(typeof folderRepoId === "string" ? { folderRepoId } : {}),
    ...(typeof folderName === "string" && isPathSegmentName(folderName) ? { folderName } : {}),
  };
}
