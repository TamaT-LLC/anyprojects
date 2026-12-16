const LEMMA_LABELS = {
  evidenceAndDecisionSafety_invariants: {
    label: "Evidence・自己修復・Decision認可・静的Plan 統合不変条件",
    group: "Evidence & Decision 統合契約",
  },
  adopt_requires_full_scope_and_live_tree_match: {
    label: "採用ゲートは full_adoptable・liveWorktree・base/spec 一致を必須要求",
    group: "Evidence Plane 採用ゲート",
  },
  contractPartial_never_adoptable: {
    label: "contract_partial は決して adoptable にならない",
    group: "Evidence Plane 採用ゲート",
  },
  repair_fuel_strictly_decreasing_and_race_free: {
    label: "自己修復は最新 checkpoint・非アクティブ時のみ発火し燃料単調減少",
    group: "有界自己修復ループ",
  },
  supervisor_cannot_escalate_via_decision: {
    label: "supervisor は Decision 解決で無サンドボックス承認・自由記述・adopt 等へ昇格不可",
    group: "Decision リモート認可境界",
  },
  static_plan_acyclic_single_parent_and_bounded: {
    label: "静的 Execution Plan v1 は非巡回・単一先行・深さ3以内・ノード8以内",
    group: "静的 Execution Plan v1",
  },
  dependsPlus_depth_lt: {
    label: "依存推移閉包は解決深さを狭義単調減少させる",
    group: "静的 Execution Plan v1",
  },
  resolveDepth_step_lt: {
    label: "直接依存先は子ノードより厳密に浅い深さを持つ",
    group: "静的 Execution Plan v1",
  },
  resolveDepth_le_fuel: {
    label: "解決深さは 1..fuel の範囲に収まる",
    group: "静的 Execution Plan v1",
  },
  resolveDepth_mono: {
    label: "十分な fuel に対して深さ解決結果は単調保存される",
    group: "静的 Execution Plan v1",
  },
  resolveDepth_unique: {
    label: "同一ノードの解決深さは fuel に依らず一意",
    group: "静的 Execution Plan v1",
  },
  findPlanNode_of_mem: {
    label: "一意 ID リストでは所属ノードを ID で一意検索できる",
    group: "静的 Execution Plan v1",
  },
  idNotIn_spec: {
    label: "idNotIn はリスト内に同一 ID が存在しないことを保証する",
    group: "静的 Execution Plan v1",
  },
};

const BRANCH_LABELS = {
  root: {
    label: "4つの Phase 7 / 7.5 中核不変条件へ分解",
    detail:
      "full_adoptable+liveTree 一致・有界自己修復レース遮断・supervisor 非昇格・静的プラン非巡回/有界性",
  },
  "root.0": {
    label: "Tree-bound 採用ゲート定理を適用",
    detail: "adopt_requires_full_scope_and_live_tree_match",
  },
  "root.1": {
    label: "有界自己修復・レース遮断定理を適用",
    detail: "repair_fuel_strictly_decreasing_and_race_free",
  },
  "root.2": {
    label: "supervisor Decision 非昇格定理を適用",
    detail: "supervisor_cannot_escalate_via_decision",
  },
  "root.3": {
    label: "静的 Execution Plan 非巡回・有界性定理を適用",
    detail: "static_plan_acyclic_single_parent_and_bounded",
  },
};

const CASE_LABELS = {
  "root.0": "採用ゲート一致",
  "root.1": "有界自己修復",
  "root.2": "supervisor 非昇格",
  "root.3": "静的 Plan 非巡回/有界",
};

export const title = {
  lemmas:
    "Evidence Plane・有界自己修復・Decision 認可・静的 Plan の補題構成（EvidenceAndDecisionSafety.lean）",
  proof: "Evidence & Decision 統合安全契約 証明ツリー（evidenceAndDecisionSafety_invariants）",
};

export function lemma(info) {
  return LEMMA_LABELS[info.shortName];
}

export function branch(info) {
  return BRANCH_LABELS[info.id];
}

export function caseLabel(_tag, info) {
  return CASE_LABELS[info.id];
}
