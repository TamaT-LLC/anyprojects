export const title =
  "ターン実行 / At-Most-Once Outbox / 権限確認・質問応答 / 起動時7ステップリカバリ";

export const colors = {
  受付と配信: "blue",
  実行と権限確認: "purple",
  障害と起動リカバリ: "orange",
  終端状態: "teal",
};

export function group(v) {
  if (v.daemonState === "crashed" || v.daemonState === "recovering") {
    return "障害と起動リカバリ";
  }
  if (v.turnStatus === "none" || v.turnStatus === "requested") {
    return "受付と配信";
  }
  if (v.turnStatus === "dispatched" || v.turnStatus === "streaming") {
    return "実行と権限確認";
  }
  return "終端状態";
}

export function state(v) {
  if (v.daemonState === "crashed") {
    return v.turnStatus === "requested" ? "障害停止 (送信前)" : "障害停止 (実行中)";
  }

  if (v.daemonState === "recovering") {
    return "起動リカバリ中 (Step 4完了)";
  }

  switch (v.turnStatus) {
    case "none":
      return "待機中";
    case "requested":
      return v.outboxStatus === "pending" ? "ターン受付済 (配信待ち)" : "起動準備中 (Outbox処理中)";
    case "dispatched":
      if (v.promptSettled) return "チェックポイント作成中";
      if (v.permStatus === "pending") return "権限承認待ち";
      if (v.elicitStatus === "pending_sync") return "質問回答待ち (同期)";
      if (v.elicitStatus === "pending_async") return "質問回答可能 (非同期)";
      return "プロンプト送信済";
    case "streaming":
      if (v.promptSettled) return "チェックポイント作成中";
      if (v.permStatus === "pending") return "権限承認待ち";
      if (v.elicitStatus === "pending_sync") return "質問回答待ち (同期)";
      if (v.elicitStatus === "pending_async") return "質問回答可能 (非同期)";
      return "応答ストリーミング中";
    case "completed":
      return "正常完了";
    case "failed":
      return "異常終了";
    case "interrupted":
      return v.recovered ? "リカバリ中断確定" : "ユーザー中断確定";
    default:
      return "不明な状態";
  }
}

export function step(action) {
  switch (action) {
    case "SendPrompt":
      return "プロンプト受付";
    case "ClaimStartTurnOutbox":
      return "Outbox取得";
    case "DispatchTurn":
      return "ACP送信 (最大1回)";
    case "StartStreaming":
      return "応答受信開始";
    case "RequestPermission":
      return "権限確認要求";
    case "ApprovePermission":
      return "権限承認";
    case "DenyPermission":
      return "権限拒否";
    case "RequestSyncElicitation":
      return "質問要求 (同期)";
    case "RequestAsyncElicitation":
      return "質問要求 (非同期)";
    case "AcceptElicitation":
      return "質問回答送信";
    case "DeclineElicitation":
      return "質問スキップ";
    case "CancelPendingElicitation":
      return "質問キャンセル";
    case "SettlePromptRpc":
      return "ACP応答完了/非同期質問即時閉鎖";
    case "CompleteTurn":
      return "ターン完了";
    case "FailTurn":
      return "実行失敗";
    case "CancelTurn":
      return "キャンセル";
    case "RuntimeInterruptTurn":
      return "稼働中ターン中断";
    case "DaemonCrash":
      return "デーモン異常終了";
    case "RecoveryStep4InterruptAndAbandon":
      return "Step 1-4: 中断確定/Outbox破棄";
    case "RecoveryStep5to7ExpireAndListen":
      return "Step 5-7: 権限・質問失効/待受再開";
    case "Done":
      return "終端維持";
    default:
      return action;
  }
}
