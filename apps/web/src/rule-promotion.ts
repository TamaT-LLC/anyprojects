import {
  isReservedScope,
  type MessageItem,
  type Project,
  type Thread,
  type Turn,
} from "@anyprojects/contracts";

/** INV-EVD-004: 一度でも外部起因のターンを実行した Worker は、その後も信頼しない。 */
export function hasUntrustedWorkerTurn(
  thread: Pick<Thread, "id" | "role"> | undefined,
  turns: Readonly<Record<string, Pick<Turn, "threadId" | "trustLevel">>>,
): boolean {
  return (
    thread?.role === "worker" &&
    Object.values(turns).some(
      (turn) => turn.threadId === thread.id && turn.trustLevel === "untrusted",
    )
  );
}

/**
 * 会話のメッセージを Project のルールにできるか。外部起因の文章を Shared Context に
 * 入れないため、ターンの信頼度を確認できないメッセージも対象から外す。
 */
export function canPromoteMessage(input: {
  readonly message: Pick<MessageItem, "role" | "status" | "text" | "threadId">;
  readonly turn: Pick<Turn, "trustLevel"> | undefined;
  readonly thread: Pick<Thread, "projectId"> | undefined;
  readonly project: Pick<Project, "id"> | undefined;
  readonly untrustedWorker: boolean;
  /** 本文の再取得を待っている間は `true`。途中までの文章をルールにしない。 */
  readonly bodyIncomplete: boolean;
}): boolean {
  const { message, turn, thread, project } = input;
  if (!project || isReservedScope(project.id) || input.bodyIncomplete) return false;
  return (
    thread?.projectId === project.id &&
    (message.role === "user" || message.role === "assistant") &&
    message.status === "complete" &&
    message.text.trim().length > 0 &&
    turn?.trustLevel === "trusted" &&
    !input.untrustedWorker
  );
}
