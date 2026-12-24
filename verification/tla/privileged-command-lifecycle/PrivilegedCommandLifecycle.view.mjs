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
  denied: "不許可",
  cancelled: "取消済み",
  finished: "終了",
  expired: "失効",
  interrupted: "中断",
};
export function group(v) {
  if (["approval", "approved"].includes(v.phase)) return "承認";
  return ["committed", "starting", "secret", "submitting", "running", "cancelling"].includes(
    v.phase,
  )
    ? "実行"
    : "終了";
}
export function state(v) {
  return labels[v.phase];
}
export function step(action) {
  return (
    {
      Approve: "個別承認",
      Commit: "開始記録",
      Spawn: "起動",
      Askpass: "接続認証",
      Submit: "単回送信",
      Delivered: "送信完了",
      CloseSocket: "接続終了",
      End: "結果確定",
      Recover: "起動時復旧",
    }[action] ?? action
  );
}
