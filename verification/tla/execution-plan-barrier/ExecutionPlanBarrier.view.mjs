export const title = "Phase 7.5 Static Execution Plan / Verified Fan-In Barrier";

export const colors = {
  合成監査: "blue",
  承認待機と契約: "blue",
  並列実装: "purple",
  監査と再検証: "teal",
  停止と終端: "orange",
};

export function group(v) {
  if (v.baton.phase !== "off") return "合成監査";
  if (v.planStatus === "blocked" || v.planStatus === "cancelled" || v.planStatus === "completed") {
    return "停止と終端";
  }
  if (v.planStatus === "awaiting_approval" || v.nodeStatus.contract !== "verified") {
    return "承認待機と契約";
  }
  if (v.nodeStatus.audit !== "pending") {
    return "監査と再検証";
  }
  return "並列実装";
}

export function state(v) {
  const { phase, fuel } = v.baton;
  if (phase === "blocked") return "差し戻し停止・人間の判断待ち";
  if (phase === "verified") return "独立承認済み・採用待ち";
  if (phase === "base") return "Base 再検証中";
  if (v.baton.deferredBase) return `監査中・Base 再検証待ち・残り ${fuel} 回`;
  if (phase === "audit") return `独立監査中・残り ${fuel} 回`;
  if (phase === "steer") return "人間の指示による修正";
  if (phase === "repair") return `修正と再検証・残り ${fuel} 回`;
  if (v.planStatus === "awaiting_approval") {
    return "計画承認待ち";
  }
  if (v.planStatus === "cancelled") {
    return "計画キャンセル確定";
  }
  if (v.planStatus === "completed") {
    return v.adoptDecisionStatus === "resolved" ? "採用解決済 (完了)" : "監査完了 (採用待ち)";
  }
  if (v.planStatus === "blocked") {
    return "ノード停止 (Blocked)";
  }
  if (v.nodeStatus.contract !== "verified") {
    return `Contract (${v.nodeStatus.contract})`;
  }
  if (v.nodeStatus.audit === "running") {
    if (v.supersededCancelInflight) return "再監査中 (旧ターン中断)";
    return v.adoptDecisionStatus === "superseded" ? "再監査中 (旧採用失効)" : "Audit 実行中";
  }
  if (v.nodeStatus.audit === "blocked") {
    if (v.nodeStatus.impl1 === "verified") return "監査差し戻し (修正指示待ち)";
    if (v.decisionPending) return "Impl1 修正中 (判断待ち)";
    if (v.nodeStatus.impl1 === "running")
      return v.implHeadChanged ? "Impl1 修正済み" : "Impl1 修正中";
    return v.implHeadChanged ? "Impl1 再検証中" : "Impl1 再検証中 (変更なし)";
  }
  if (v.nodeStatus.impl1 === "verified" && v.nodeStatus.impl2 === "verified") {
    return "Impl 完了 (Audit 待機)";
  }
  if (v.decisionPending) {
    return `Impl1 判断待ち / Impl2 (${v.nodeStatus.impl2})`;
  }
  return `並列 Impl (${v.nodeStatus.impl1} / ${v.nodeStatus.impl2})`;
}

export function step(action) {
  switch (action) {
    case "ApproveReviewedPlan":
      return "合成監査付き Plan 承認";
    case "HumanSteerResetBaton":
      return "人間の再開指示で残り回数を補充";
    case "DeferBaseDuringAudit":
      return "監査中の Base 進行";
    case "IndependentReject":
      return "差し戻し";
    case "RepairVerified":
      return "修正後の検証合格";
    case "IndependentApprove":
      return "独立承認";
    case "UnsafeOrInterrupted":
      return "安全条件違反・中断";
    case "AdvanceLocalBase":
      return "Base 進行";
    case "BasePassed":
      return "Base 検証合格";
    case "BatonSettled":
      return "終端維持";
    case "ApprovePlan":
      return "計画承認";
    case "BeginVerify":
      return "独立検証開始";
    case "ContractPass":
      return "Contract 合格";
    case "Impl1PauseForDecision":
      return "Impl1 判断停止";
    case "ResolveImpl1Decision":
      return "Impl1 判断解決";
    case "Impl1Pass":
      return "Impl1 合格";
    case "Impl2Pass":
      return "Impl2 合格";
    case "NodeCrashOrReject":
      return "クラッシュ/検証拒否";
    case "RecoverBlockedNode":
      return "Blocked 復帰";
    case "CancelBlockedPlan":
      return "Blocked 計画取消";
    case "StartAudit":
      return "Audit 開始";
    case "AuditRequestChanges":
      return "監査差し戻し";
    case "AuditRequestChangesAfterApproval":
      return "採用前に承認を差し戻し";
    case "EditRejectedImpl":
      return "Impl1 ツリー変更";
    case "BaseAdvanceWhileAwaitingFix":
      return "差し戻し中の Base 進行";
    case "ReverifyUnchangedImpl":
      return "未修正のため再監査待機";
    case "SteerImplAfterAuditReject":
      return "人間が Impl1 に修正指示";
    case "ReverifyImplAfterAuditReject":
      return "再検証合格・再監査開始";
    case "AuditComplete":
      return "監査承認";
    case "BaseAdvanceReverifyImpl1":
      return "Base 進行・再監査";
    case "SupersededAuditTurnInterrupted":
      return "旧 Audit 中断回収";
    case "ResolveAdopt":
      return "採用 Decision 解決";
    case "TerminalStutter":
      return "終端維持";
    default:
      return action;
  }
}
