const LEMMA_LABELS = {
  turnContractAndSafety_invariants: {
    label: "ターン契約・安全境界 統合不変条件",
    group: "ターン・安全境界契約",
  },
  terminal_turn_irreversible: {
    label: "終端ターン状態 (completed/failed/interrupted) は不可逆",
    group: "ターン状態機械",
  },
  startTurn_always_atMostOnce: {
    label: "START_TURN は常に at-most-once (idempotent 禁止)",
    group: "Outbox 冪等性契約",
  },
  safeMode_monotone: {
    label: "クラッシュ追加で Safe Mode は解除されない (単調性)",
    group: "Crash-Loop Safe Mode",
  },
  recentCrashes_append_length_ge: {
    label: "クラッシュ履歴追記でウィンドウ内件数は単調非減少",
    group: "Crash-Loop Safe Mode",
  },
  untrusted_spawn_requires_approval: {
    label: "untrusted トリガーは spawn_worker を自動承認不可",
    group: "認可・Read-Only 防御",
  },
  chat_cannot_spawn: {
    label: "Chat は信頼レベルにかかわらず Worker を起動できない",
    group: "認可・Read-Only 防御",
  },
  coordinator_readonly_denies_mutations: {
    label: "Coordinator は write/edit/bash を機械的に deny",
    group: "認可・Read-Only 防御",
  },
  untrusted_external_mcp_requires_approval: {
    label: "untrusted トリガーは外部 MCP 呼び出しに人間承認必須",
    group: "認可・Read-Only 防御",
  },
  pairingTicket_single_consumption: {
    label: "ワンタイムペアリングチケットは1回限り消費",
    group: "モバイル E2EE 境界",
  },
  e2eeGateway_rejects_bearer_and_local: {
    label: "E2EE ゲートウェイは apd_ トークンと local 昇格を拒否",
    group: "モバイル E2EE 境界",
  },
  push_isolation_and_revocation: {
    label: "Push 登録の端末分離と失効時の WS/Push 同時遮断",
    group: "モバイル E2EE 境界",
  },
  untrusted_never_lockscreen_approved: {
    label: "untrusted 承認はロック画面クイック承認不可",
    group: "モバイル E2EE 境界",
  },
};

const BRANCH_LABELS = {
  root: {
    label: "11個のターン契約・E2EE 安全境界不変条件へ分解",
    detail:
      "終端不可逆・at-most-once・Safe Mode・untrusted 承認・Coordinator RO・外部 MCP 承認・Chat 権限・E2EE/Push 境界",
  },
  "root.0": {
    label: "終端ターン不可逆性を適用",
    detail: "terminal_turn_irreversible",
  },
  "root.1": {
    label: "START_TURN at-most-once 契約を適用",
    detail: "startTurn_always_atMostOnce",
  },
  "root.2": {
    label: "Safe Mode 単調性定理を適用",
    detail: "safeMode_monotone",
  },
  "root.3": {
    label: "untrusted spawn_worker 承認ゲート定理を適用",
    detail: "untrusted_spawn_requires_approval",
  },
  "root.4": {
    label: "Coordinator Read-Only 防御定理を適用",
    detail: "coordinator_readonly_denies_mutations",
  },
  "root.5": {
    label: "untrusted 外部 MCP 承認必須定理を適用",
    detail: "untrusted_external_mcp_requires_approval",
  },
  "root.6": { label: "Chat の Worker 起動禁止を適用", detail: "chat_cannot_spawn" },
  "root.7": {
    label: "ペアリングチケット単一消費定理を適用",
    detail: "pairingTicket_single_consumption",
  },
  "root.8": {
    label: "E2EE ゲートウェイ境界定理を適用",
    detail: "e2eeGateway_rejects_bearer_and_local",
  },
  "root.9": {
    label: "Push 端末分離・失効遮断定理を適用",
    detail: "push_isolation_and_revocation",
  },
  "root.10": {
    label: "untrusted ロック画面承認禁止定理を適用",
    detail: "untrusted_never_lockscreen_approved",
  },
};

const CASE_LABELS = {
  "root.0": "終端不可逆",
  "root.1": "at-most-once",
  "root.2": "Safe Mode 単調性",
  "root.3": "untrusted 承認必須",
  "root.4": "Coordinator RO",
  "root.5": "untrusted 外部 MCP 承認",
  "root.6": "Chat から起動不可",
  "root.7": "チケット1回消費",
  "root.8": "E2EE 境界",
  "root.9": "Push 分離・失効",
  "root.10": "ロック画面承認禁止",
};

export const title = {
  lemmas: "ターン状態機械・Outbox・Safe Mode・認可境界の補題構成（TurnContractAndSafety.lean）",
  proof: "ターン契約・安全境界 統合証明ツリー（turnContractAndSafety_invariants）",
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
