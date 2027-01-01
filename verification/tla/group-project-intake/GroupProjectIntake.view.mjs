export const title = "グループからの配送と Project のクローズ / P1";
export const colors = { 待機: "blue", 配送: "purple", 完了: "teal" };

export function group(v) {
  if (v.closed.P1) return "完了";
  return v.GroupCoordinator === "idle" ? "待機" : "配送";
}

export function state(v) {
  if (v.closed.P1) return "P1 クローズ済み";
  const mode =
    v.GroupCoordinator === "idle" ? "Group Coordinator 待機中" : "Group Coordinator 起動中";
  const turn = {
    idle: v.workOpen.P1 ? "判断待ち" : "待機",
    running_auto: "自律実行",
    running_intake: v.workOpen.P1 ? "判断待ちで指示を実行" : "指示を実行",
  }[v.turn.P1];
  return [mode, turn + (Object.keys(v.intakeQueue.P1).length ? "・未配達あり" : "")];
}

export function step(action) {
  return (
    {
      HumanGroupPrompt: "人間の発話",
      EndGroupTurn: "取り次ぎ終了",
      HumanDirect: "直接配送",
      GroupDispatch: "取り次ぎ",
      StartIntake: "先頭を配達",
      BackgroundWake: "自律起動",
      CompleteTurn: "ターン完了",
      CreateDecision: "判断を依頼",
      ResolveDecision: "判断を確定",
      CommitClose: "クローズ",
    }[action] ?? action
  );
}
