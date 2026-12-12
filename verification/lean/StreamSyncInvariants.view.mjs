const LEMMA_LABELS = {
  streamSync_invariants: {
    label: "ストリーム同期 4大不変条件の統合定理",
    group: "ストリーム同期契約",
  },
  applyStream_preserves_prefix: {
    label: "正当な重複チャンク適用後も prefix 関係を保持",
    group: "ストリーム同期契約",
  },
  applyStream_idempotent: {
    label: "受信済み範囲チャンクの再適用は冪等 (text 不変)",
    group: "ストリーム同期契約",
  },
  applyStream_noop_when_complete: {
    label: "complete 確定後の stream フレームは完全 noop",
    group: "ストリーム同期契約",
  },
  completed_exact_match: {
    label: "prefix かつ長一致 ⇒ client = server (ゼロ置換根拠)",
    group: "ストリーム同期契約",
  },
  validChunk_suffix_eq: {
    label: "重複分切落し後の suffix は server.drop(have) の先頭切片",
    group: "配列スライス補題",
  },
  isPrefix_split: {
    label: "prefix 分解: xs ++ ys.drop(xs.length) = ys",
    group: "配列スライス補題",
  },
  isPrefix_take_eq: {
    label: "prefix の先頭 take は元の列に一致",
    group: "配列スライス補題",
  },
};

const BRANCH_LABELS = {
  root: {
    label: "4つのストリーム同期不変条件へ分解",
    detail: "prefix 保持・冪等性・完了後 noop・ゼロ置換完全一致",
  },
  "root.0": {
    label: "prefix 保持定理を適用",
    detail: "applyStream_preserves_prefix",
  },
  "root.1": {
    label: "既受信チャンク冪等性定理を適用",
    detail: "applyStream_idempotent",
  },
  "root.2": {
    label: "完了後 noop 定理を適用",
    detail: "applyStream_noop_when_complete",
  },
  "root.3": {
    label: "長一致による完全一致定理を適用",
    detail: "completed_exact_match",
  },
};

const CASE_LABELS = {
  "root.0": "prefix 保持",
  "root.1": "再適用冪等",
  "root.2": "完了後 noop",
  "root.3": "長一致=完全一致",
};

export const title = {
  lemmas: "WebSocket ストリーム同期不変条件の補題構成（StreamSyncInvariants.lean）",
  proof: "ストリーム同期 4大不変条件の証明ツリー（streamSync_invariants）",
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
