export const title = "Project の接続先と Worker の実行先";
export const colors = {
  作成前: "blue",
  Gitなし: "purple",
  Gitあり: "teal",
  再接続待ち: "orange",
};

export function group(v) {
  if (v.pinned === "unset") return "作成前";
  if (v.pinned === "workspace") return "Gitなし";
  return v.attached.includes(v.pinned) ? "Gitあり" : "再接続待ち";
}

export function state(v) {
  const target = group(v);
  if (target === "作成前") return v.primary === "workspace" ? "未接続" : "接続済み";
  if (target === "再接続待ち") return "Worker の対象が切断中";
  const label = target === "Gitなし" ? "Workspace" : v.pinned === v.primary ? "既定" : "既定以外";
  return label + (v.workerTarget === "idle" ? "・待機" : "・実行中");
}

export function step(action) {
  return (
    {
      Attach: "接続",
      Detach: "切断",
      SetPrimary: "既定を変更",
      MainStart: "会話を開始",
      MainFinish: "会話を終了",
      CreateWorker: "Worker を作成",
      WorkerStart: "Worker を開始",
      WorkerFinish: "Worker を終了",
    }[action] ?? action
  );
}
