export const title = "先行 2 件の決済と予約の解禁または取消";
export const colors = { 予約中: "blue", 解禁済み: "teal", 取消済み: "orange" };

export function group(v) {
  if (v.hold === "held") return "予約中";
  return v.hold === "released" ? "解禁済み" : "取消済み";
}

export function state(v) {
  const results = Object.values(v.settled);
  const succeeded = results.every((result) => result === "succeeded");
  if (v.hold === "cancelled") return succeeded ? "全件成功後も取消を維持" : "予約取消";
  if (v.actor === "auto") return "全件成功で自動解禁";
  if (v.hold === "released") return succeeded ? "全件成功後も再投入なし" : "手動解禁";
  if (results.includes("blocked_untrusted")) {
    const external = Object.values(v.evidence).filter((e) => !e.trusted);
    if (external.some((e) => e.outcome === "failed")) return "未信頼の失敗で保留";
    if (external.some((e) => e.outcome === "cancelled")) return "未信頼の取消で保留";
    return "信頼を確認できず";
  }
  if (results.includes("failed")) return "先行作業が失敗";
  if (results.includes("cancelled")) return "先行作業を取消";
  if (results.includes("succeeded")) return "先行 1 件が成功";
  if (Object.values(v.evidence).some((e) => e.outcome === "completed")) return "着地待ち";
  return "先行作業中";
}

export function step(action, from, to) {
  if (action === "Manual") return to.hold === "released" ? "今すぐ送る" : "予約を取り消す";
  if (from.hold !== "held") return "遅れて着地";
  return to.actor === "auto" ? "最後の決済と同時に投入" : "先行結果を確認";
}
