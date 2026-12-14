const LEMMA_LABELS = {
  circuitBreakerAndArena_invariants: {
    label: "Circuit Breaker・Arena 公平性/勝者採用 統合不変条件",
    group: "フェイルオーバー・Arena 契約",
  },
  open_circuit_blocks_dispatch: {
    label: "open 状態のエンジンへは絶対にディスパッチ不可",
    group: "Circuit Breaker",
  },
  failover_never_selects_failed_or_open: {
    label: "フェイルオーバー先は失敗元・非 closed を絶対に選ばない",
    group: "Quota フェイルオーバー",
  },
  selectFailoverTarget_satisfies_candidate: {
    label: "selectFailoverTarget が返した候補は選択述語を満たす",
    group: "Quota フェイルオーバー",
  },
  all_open_returns_none: {
    label: "全エンジン非 closed 時は none（人間エスカレーション強制）",
    group: "Quota フェイルオーバー",
  },
  arena_fairness_shared_snapshot: {
    label: "有効 Arena の全 Worker は同一 (repoId, baseCommit, contextVersion) を共有",
    group: "Arena 公平性",
  },
  adopt_produces_unique_winner: {
    label: "勝者採用で adopted・単一 winnerId 確定・敗者全員 archived",
    group: "Arena 勝者採用",
  },
  adopted_arena_irreversible: {
    label: "adopted 確定後の Arena は再採用・勝者差し替え不可",
    group: "Arena 勝者採用",
  },
};

const BRANCH_LABELS = {
  root: {
    label: "6つの Circuit Breaker・Arena 不変条件へ分解",
    detail:
      "open 遮断・安全フェイルオーバー・全滅時 none・公平スナップショット・単一勝者・不可逆採用",
  },
  "root.0": {
    label: "open サーキット遮断定理を適用",
    detail: "open_circuit_blocks_dispatch",
  },
  "root.1": {
    label: "フェイルオーバー安全選択定理を適用",
    detail: "failover_never_selects_failed_or_open",
  },
  "root.2": {
    label: "全エンジン非 closed 時の none 保証定理を適用",
    detail: "all_open_returns_none",
  },
  "root.3": {
    label: "Arena 同一スナップショット公平性定理を適用",
    detail: "arena_fairness_shared_snapshot",
  },
  "root.4": {
    label: "単一勝者確定・敗者アーカイブ定理を適用",
    detail: "adopt_produces_unique_winner",
  },
  "root.5": {
    label: "採用済み Arena の不可逆性定理を適用",
    detail: "adopted_arena_irreversible",
  },
};

const CASE_LABELS = {
  "root.0": "open 遮断",
  "root.1": "安全フェイルオーバー",
  "root.2": "全非 closed→none",
  "root.3": "Arena 公平性",
  "root.4": "単一勝者・敗者破棄",
  "root.5": "採用不可逆",
};

export const title = {
  lemmas:
    "Circuit Breaker・Quota フェイルオーバー・Arena 公平性/採用の補題構成（CircuitBreakerAndArena.lean）",
  proof:
    "Circuit Breaker・Arena 公平性/勝者採用 統合証明ツリー（circuitBreakerAndArena_invariants）",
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
