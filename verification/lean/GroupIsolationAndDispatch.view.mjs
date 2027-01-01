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
