export const title = "特権コマンドの個別承認と単回実行";
export const colors = { 承認: "blue", 実行: "purple", 終了: "teal" };
const labels = {
  approval: "承認待ち",
  approved: "承認済み",
  committed: "開始記録済み",
  starting: "起動中",
  secret: "入力待ち",
  submitting: "送信中",
  running: "実行中",
  cancelling: "取消処理中",
  retry_confirmed: "初回読取前の取消確認",
  denied: "不許可",
  cancelled: "取消済み",
  finished: "終了",
  expired: "失効",
  interrupted: "中断",
};
export function group(v) {
  if (["approval", "approved"].includes(v.phase)) return "承認";
  return [
    "committed",
    "starting",
    "secret",
    "submitting",
    "running",
    "cancelling",
    "retry_confirmed",
  ].includes(v.phase)
    ? "実行"
    : "終了";
}
export function state(v) {
  if (v.retry !== "none") return "終端記録の再試行待ち";
  if (v.phase === "interrupted" && v.alive) return "中断記録済み・排他継続";
  if (v.phase === "secret" && v.sender !== "none")
    return v.sender === "other" ? "別の所有者からの入力" : "所有者の入力を照合";
  if (v.ran && v.phase === "starting") return "入力なしで実行中";
  if (v.authenticated && v.phase === "cancelling") return "入力待ちを取消中";
  if (v.ran && v.phase === "cancelling") return "入力なしの実行結果待ち";
  return labels[v.phase];
}
export function step(action) {
  return (
    {
      Approve: "個別承認",
      Commit: "開始記録",
      Spawn: "起動",
      Askpass: "接続認証",
      NoPassword: "入力なしで実行",
      Attempt: "送信を試行",
      RetryAfterClose: "未実行を確認",
      Submit: "単回送信",
      Delivered: "送信完了",
      CloseSocket: "接続終了",
      Rollback: "終端記録失敗",
      Reap: "プロセス終了・排他解除",
      End: "結果確定",
      Recover: "起動時復旧",
    }[action] ?? action
  );
}
