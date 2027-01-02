export const title = "グループからの配送と Project のクローズ / P1";
export const colors = { 待機: "blue", 配送: "purple", 予約: "orange", 完了: "teal" };

export function group(v) {
  if (v.closed.P1) return "完了";
  if (v.hold === "held") return "予約";
  if (v.hold === "released") return "配送";
  return v.GroupCoordinator === "idle" ? "待機" : "配送";
}

export function state(v) {
  if (v.closed.P1) return "P1 クローズ済み";
  if (v.hold === "held") {
    const reason = {
      pending: "先行作業中",
      completed: v.evidence.trusted ? "着地待ち" : "信頼を確認できず",
      failed: "先行作業が失敗",
      cancelled: "先行作業を取消",
    }[v.evidence.outcome];
    return ["P1 予約中", reason];
  }
  if (v.hold === "cancelled") return "予約取消済み";
  if (v.hold === "released") return "解禁済み";
  const mode =
    v.GroupCoordinator === "idle" ? "Group Coordinator 待機中" : "Group Coordinator 起動中";
  const turn = {
    idle: v.workOpen.P1 ? "判断待ち" : "待機",
    running_auto: "自律実行",
    running_intake: v.workOpen.P1 ? "判断待ちで指示を実行" : "指示を実行",
  }[v.turn.P1];
  return [mode, turn + (Object.keys(v.intakeQueue.P1).length ? "・未配達あり" : "")];
}

export function step(action, _from, to) {
  return (
    {
      HumanGroupPrompt: "人間の発話",
      EndGroupTurn: "取り次ぎ終了",
      HumanDirect: "直接配送",
      GroupDispatch: "取り次ぎ",
      ReserveAfter: "P2 に配送し P1 を予約",
      ObserveClosure: to.hold === "released" ? "着地して自動解禁" : "先行結果を確認",
      HumanResolve: to.hold === "released" ? "手動解禁" : "予約を取消",
      StartIntake: "先頭を配達",
      BackgroundWake: "自律起動",
      CompleteTurn: "ターン完了",
      CreateDecision: "判断を依頼",
      ResolveDecision: "判断を確定",
      CommitClose: "クローズ",
    }[action] ?? action
  );
}
