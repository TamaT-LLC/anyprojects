export const title = "Evidence Gate / 採用契約 / 有界自己修復 / 割込遮断 / リカバリ失効";

export const colors = {
  ターン実行中: "blue",
  検証と承認: "purple",
  修復停止と障害回復: "orange",
  採用資格と収束: "teal",
};

export function group(v) {
  if (v.daemonState === "crashed" || v.daemonState === "recovering" || v.repairHalted) {
    return "修復停止と障害回復";
  }
  if (v.turnStatus === "streaming" || v.turnStatus === "finish_claimed") {
    return "ターン実行中";
  }
  if (v.adopted || v.prCreated || v.evStatus === "passed" || v.turnStatus === "interrupted") {
    return "採用資格と収束";
  }
  return "検証と承認";
}

export function state(v) {
  if (v.daemonState === "crashed") {
    return "デーモン異常終了";
  }
  if (v.daemonState === "recovering") {
    return "起動リカバリ Step4 (中断確定)";
  }
  if (v.turnStatus === "streaming") {
    return v.turnKind === "repair" ? "修復ターン実行中" : "Worker ターン実行中";
  }
  if (v.turnStatus === "finish_claimed") {
    return "finish(done) 申告済 (未検証)";
  }
  if (v.adopted) {
    return "ローカルマージ採用確定";
  }
  if (v.runStatus === "awaiting_approval") {
    return "検証実行 承認待ち";
  }
  if (v.runStatus === "queued" || v.runStatus === "running") {
    return "独立検証実行中";
  }
  if (v.turnStatus === "interrupted" || v.evStatus === "interrupted") {
    return "リカバリ中断確定 (承認失効)";
  }
  if (v.repairHalted) {
    return "自己修復停止 (要人間判断)";
  }
  if (v.evStatus === "failed") {
    return "検証失敗 (修復判定)";
  }
  if (v.prCreated) {
    return v.evBase === v.baseSeq && v.evCp === v.latestCp && !v.liveTreeDirty
      ? "PR 作成/更新済"
      : "PR 後 (要再検証)";
  }
  if (v.evStatus === "passed") {
    if (v.evScope === "contract_partial") {
      return "Contract 部分合格 (採用不可)";
    }
    if (v.liveTreeDirty) {
      return "検証後 Worktree 編集 (Stale)";
    }
    if (v.evBase !== v.baseSeq) {
      return "Base 進行 (Stale/再検証待ち)";
    }
    return "Full 検証合格 (採用可能)";
  }
  return "検証待機中";
}

export function step(action) {
  switch (action) {
    case "WorkerClaimFinish":
      return "finish(done) 申告";
    case "CompleteTurn":
      return "CompleteTurn (検証キュー)";
    case "StartVerificationDirect":
      return "サンドボックス検証開始";
    case "StartVerificationNeedsApproval":
      return "検証承認要求";
    case "ApproveVerificationPerm":
      return "検証実行を承認";
    case "DenyVerificationPerm":
      return "検証実行を拒否";
    case "FinishVerificationPass":
      return "検証合格";
    case "FinishVerificationFail":
      return "検証失敗";
    case "QueueVerificationForLatest":
      return "最新チェックポイント検証";
    case "ScheduleRepairTurn":
      return "自己修復ターン起動";
    case "HaltRepairLoop":
      return "自己修復停止";
    case "UserNewTurn":
      return "ユーザー新ターン割込/継続";
    case "LiveWorktreeEdit":
      return "検証後未コミット編集";
    case "ManualCheckpointAndReverify":
      return "手動チェックポイント再検証";
    case "AdvanceBase":
      return "Base ブランチ進行";
    case "ReverifyOnBaseAdvance":
      return "Base 追従自動再検証";
    case "AdoptMerge":
      return "ローカルマージ採用";
    case "CreateOrUpdatePR":
      return "PR 作成/更新";
    case "DaemonCrash":
      return "デーモン異常終了";
    case "RecoveryStep4":
      return "Step4: Turn/Run 中断";
    case "RecoveryStep5":
      return "Step5: Pending 承認失効";
    case "Done":
      return "終端維持";
    default:
      return action;
  }
}
