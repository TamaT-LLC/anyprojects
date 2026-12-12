export const title =
  "Coordinator Durable Inbox / ターンスケジューラ / 暴走防止 / Worker催促プロトコル";

export const colors = {
  待機と受信キュー: "blue",
  ターン実行中: "purple",
  割込と暴走防止: "orange",
  収束完了: "teal",
};

function isWorkerFinished(v) {
  return v.workerStatus === "completed" || v.workerStatus === "needs_input";
}

export function group(v) {
  if (v.pendingUserInterrupt || v.autonomousPaused) {
    return "割込と暴走防止";
  }
  if (v.coordTurn === "running_user" || v.coordTurn === "running_system") {
    return "ターン実行中";
  }
  if (v.inbox === "none" && isWorkerFinished(v)) {
    return "収束完了";
  }
  return "待機と受信キュー";
}

export function state(v) {
  if (v.pendingUserInterrupt) {
    return "割込キャンセル済 (再キュー済)";
  }
  if (v.autonomousPaused) {
    return "自律実行一時停止 (人間再開待ち)";
  }
  if (v.coordTurn === "running_system") {
    return "自律ターン実行中";
  }
  if (v.coordTurn === "running_user") {
    return v.queuedUserMsg ? "ユーザーターン実行中 (次発話待機)" : "ユーザーターン実行中";
  }
  if (v.inbox === "pending_wake") {
    return "起動通知あり (デバウンス待ち)";
  }
  if (v.inbox === "pending_nowake") {
    return "保留通知あり (非起動)";
  }
  if (isWorkerFinished(v)) {
    return "収束完了 (Worker終了済)";
  }
  return "待機中 (Worker稼働/催促中)";
}

export function step(action) {
  switch (action) {
    case "EnqueueNoWakeInbox":
      return "非起動通知を受信";
    case "EnqueueWakeInbox":
      return "起動通知を受信";
    case "WorkerCallFinish":
      return "Worker完了報告";
    case "WorkerNudgeForFinish":
      return "Worker完了催促 (最大1回)";
    case "WorkerEscalateNeedsInput":
      return "Worker要入力エスカレーション";
    case "StartSystemTurn":
      return "自律ターン起動";
    case "PauseOnAutonomousLimit":
      return "連続上限到達 (一時停止)";
    case "HumanResumeAutonomous":
      return "人間による自律再開";
    case "StartUserTurn":
      return "ユーザーターン起動";
    case "CancelSystemTurnForUser":
      return "ユーザー割込キャンセル/再キュー";
    case "StartMergedUserTurn":
      return "統合ユーザーターン即起動";
    case "QueueUserDuringUserTurn":
      return "後続ユーザー発話を待機キュー投入";
    case "CompleteAndStartQueuedUserTurn":
      return "ターン完了+待機発話を連続起動";
    case "CompleteCoordTurn":
      return "ターン完了";
    case "Done":
      return "収束維持";
    default:
      return action;
  }
}
