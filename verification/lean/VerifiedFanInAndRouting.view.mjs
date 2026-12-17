const LEMMA_LABELS = {
  verifiedFanInAndRouting_invariants: {
    label: "Phase 8 Fan-In Plan・Integration Train・Red->Green・Non-Git マニフェスト統合契約",
    group: "Phase 8 Fan-In & Routing 統合契約",
  },
  v2_plan_acyclic_bounded_and_fanin_gated: {
    label: "Plan v2 は非巡回・深さ3・ノード8以内かつ複数親は同一リポ audit 限定",
    group: "Execution Plan v2 (AC-801/802)",
  },
  dependsPlusV2_depth_lt: {
    label: "v2 依存推移閉包は解決深さを狭義単調減少させる",
    group: "Execution Plan v2 (AC-801/802)",
  },
  resolveDepthV2_step_lt: {
    label: "直接依存先は子ノードより厳密に浅い深さを持つ",
    group: "Execution Plan v2 (AC-801/802)",
  },
  resolveDepthV2_le_fuel: {
    label: "解決深さは 1..fuel の範囲に収まる",
    group: "Execution Plan v2 (AC-801/802)",
  },
  resolveDepthV2_mono: {
    label: "十分な fuel に対して深さ解決結果は単調保存される",
    group: "Execution Plan v2 (AC-801/802)",
  },
  resolveDepthV2_unique: {
    label: "同一ノードの解決深さは fuel に依らず一意",
    group: "Execution Plan v2 (AC-801/802)",
  },
  maxDepthWith_mem: {
    label: "親リスト中の任意ノードの深さは最大深さ以下",
    group: "Execution Plan v2 (AC-801/802)",
  },
  maxDepthWith_le_fuel: {
    label: "親リスト最大深さは各親の燃料上限以下",
    group: "Execution Plan v2 (AC-801/802)",
  },
  maxDepthWith_mono: {
    label: "親リスト最大深さは単調拡大に対して保存される",
    group: "Execution Plan v2 (AC-801/802)",
  },
  findPlanNode_of_mem: {
    label: "一意 ID リストでは所属ノードを ID で一意検索できる",
    group: "Execution Plan v2 (AC-801/802)",
  },
  findPlanNode_some_mem: {
    label: "ID 検索で得られたノードは元リストに所属し ID が一致する",
    group: "Execution Plan v2 (AC-801/802)",
  },
  idNotIn_spec: {
    label: "idNotIn はリスト内に同一 ID が存在しないことを保証する",
    group: "Execution Plan v2 (AC-801/802)",
  },
  integration_train_adopt_requires_combined_verification_and_live_trees: {
    label: "Integration Train 採用は全メンバー full_adoptable・live一致・合成検証合格を必須要求",
    group: "Ephemeral Integration Train (AC-801)",
  },
  red_green_requires_base_fail_and_merged_pass: {
    label: "Red->Green 証明は baseSha での非0終了と mergedTreeHash での0終了を必須要求",
    group: "Red->Green & Non-Git (AC-804)",
  },
  non_git_manifest_never_enables_git_adopt: {
    label: "Non-Git マニフェスト検証は Git 採用を一切開かず、差分変更で即時 Stale 化",
    group: "Red->Green & Non-Git (AC-804)",
  },
};

const BRANCH_LABELS = {
  root: {
    label: "4つの Phase 8 Verified Fan-In & Routing 不変条件へ分解",
    detail:
      "Plan v2 Fan-in 制約・Integration Train 合成採用・Red->Green 再現証明・Non-Git マニフェスト隔離",
  },
  "root.0": {
    label: "Plan v2 非巡回・有界・Fan-in 制限定理を適用",
    detail: "v2_plan_acyclic_bounded_and_fanin_gated",
  },
  "root.1": {
    label: "Integration Train 合成検証・live ツリー一致定理を適用",
    detail: "integration_train_adopt_requires_combined_verification_and_live_trees",
  },
  "root.2": {
    label: "Red->Green 再現証明定理を適用",
    detail: "red_green_requires_base_fail_and_merged_pass",
  },
  "root.3": {
    label: "Non-Git マニフェスト非採用・Stale 定理を適用",
    detail: "non_git_manifest_never_enables_git_adopt",
  },
};

const CASE_LABELS = {
  "root.0": "Plan v2 Fan-In",
  "root.1": "Integration Train",
  "root.2": "Red->Green 証明",
  "root.3": "Non-Git マニフェスト",
};

export const title = {
  lemmas:
    "Phase 8 Fan-In Plan・Integration Train・Red->Green・Non-Git の補題構成（VerifiedFanInAndRouting.lean）",
  proof:
    "Phase 8 Verified Fan-In & Routing 統合安全契約 証明ツリー（verifiedFanInAndRouting_invariants）",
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
