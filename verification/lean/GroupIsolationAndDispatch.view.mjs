export const title = {
  lemmas: "グループ内の権限と配送の補題",
  proof: "グループ内の隔離と配送の安全性",
};

const rules = {
  untrusted_never_dispatches_across_projects: "ターンと台帳の出所を検査",
  supervisor_cannot_mutate_or_dispatch_group: "supervisor の変更拒否と表示制限",
  coordinator_redacts_untrusted_titles: "台帳のタイトルを所属と出所で絞り込む",
  inherited_permissions_never_exceed_group_or_grant_privilege: "権限の上限と個別承認を維持",
  group_worker_budget_and_sibling_conflict_safety: "Worker の合計上限と競合時の人間判断",
  automatic_release_requires_all_gates: "全先行の成功・信頼・解禁条件を照合",
  untrusted_release_requires_owner_confirmation: "untrusted の場合は人間が確認",
  release_preserves_human_slice_and_ignores_outputs: "人間の原文を固定し先行出力を除外",
  held_intakes_do_not_block_fifo: "予約を飛ばして配達可能な先頭を選択",
  held_blocks_target_and_unsettled_predecessor_close: "宛先と未決済の先行案件のクローズを阻止",
};

export function lemma(info) {
  if (info.shortName === "groupIsolationAndDispatch_invariants") {
    return { label: "グループの安全性", group: "統合定理" };
  }
  const label = rules[info.shortName];
  if (label) return { label, group: "検証項目" };
}

export function branch(info) {
  const rule = Object.entries(rules).find((_, i) => info.id === `root.${i}`);
  if (rule) return { label: rule[1], detail: rule[0] };
}
