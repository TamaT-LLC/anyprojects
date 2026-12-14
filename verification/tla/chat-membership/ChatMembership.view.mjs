export const title = "チャットの所属変更と実行中の保護";
export const colors = { 下書き: "blue", 未所属: "purple", 所属中: "teal" };
export function group(v) {
  return v.scope === "draft" ? "下書き" : v.scope === "solo" ? "未所属" : "所属中";
}
export function state(v) {
  if (v.scope === "draft") return "初回送信前";
  const phase = v.phase === "running" ? "実行中" : v.phase === "approval" ? "承認待ち" : "待機";
  return `${group(v)}・${phase}`;
}
export function step(action) {
  return (
    {
      Send: "送信",
      RequestApproval: "承認を依頼",
      ResolveApproval: "承認を解決",
      EndTurn: "完了",
      Interrupt: "中断",
      Move: "所属を変更",
      WorkerStart: "Worker 開始",
      WorkerFinish: "Worker 終了",
    }[action] ?? action
  );
}
