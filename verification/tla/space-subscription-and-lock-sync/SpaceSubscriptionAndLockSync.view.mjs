export const title = "Space の購読世代とロック同期";
export const colors = { 同期: "blue", 決裁: "teal" };
export function group(v) {
  return v.approved ? "決裁" : "同期";
}
export function state(v) {
  return `${v.approved ? "決裁済み" : v.loaded === v.reqGen ? "読込済み" : "切替中"} ${v.reqGen}`;
}
export function step(a) {
  return (
    {
      Click: "部屋選択",
      Snapshot: "受信",
      Approve: "決裁",
      Restart: "再起動",
      Frame: "ロック更新",
      Display: "表示変更",
    }[a] ?? a
  );
}
