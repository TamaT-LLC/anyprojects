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
  review_fuel_decreases: {
    label: "差し戻しごとに残り回数が減り却下した head を記録する",
    group: "承認済み Plan の独立監査",
  },
  review_stops_on_guard: {
    label: "安全条件違反・振動・燃料切れで即停止する",
    group: "承認済み Plan の独立監査",
  },
  review_trace_bounded: {
    label: "自動差し戻しの列は初期回数以内で、却下済み head と重複しない",
    group: "承認済み Plan の独立監査",
  },
  review_increase_requires_human: {
    label: "残り回数の増加には full の人間による再開が必要",
    group: "承認済み Plan の独立監査",
  },
  carry_requires_independent_approval: {
    label: "Base 進行後の承認継承には同じ head・仕様と独立承認が必要",
    group: "承認済み Plan の独立監査",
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
    label: "採用・修復・認可・独立監査・静的 Plan の安全条件へ分解",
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
  "root.3": { label: "差し戻しの残り回数と却下履歴", detail: "review_fuel_decreases" },
  "root.4": { label: "差し戻しの停止条件", detail: "review_stops_on_guard" },
  "root.5": { label: "差し戻し列の長さと重複の排除", detail: "review_trace_bounded" },
  "root.6": { label: "残り回数を補充する権限", detail: "review_increase_requires_human" },
  "root.7": { label: "Base 進行後の承認継承", detail: "carry_requires_independent_approval" },
  "root.8": {
    label: "静的 Execution Plan 非巡回・有界性定理を適用",
    detail: "static_plan_acyclic_single_parent_and_bounded",
  },
};

const CASE_LABELS = {
  "root.0": "採用ゲート一致",
  "root.1": "有界自己修復",
  "root.2": "supervisor 非昇格",
  "root.3": "燃料減少",
  "root.4": "即時停止",
  "root.5": "回数上限と重複排除",
  "root.6": "人間による再開",
  "root.7": "独立承認の継承",
  "root.8": "静的 Plan 非巡回/有界",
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
