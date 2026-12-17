const LEMMA_LABELS = {
  mediaDeliveryAndProvenance_invariants: {
    label: "Phase 9 Media Delivery・Provenance・CAS Unlink 統合契約",
    group: "Phase 9 Media Artifact 統合契約",
  },
  e2ee_never_issues_plaintext_ticket: {
    label: "E2EE 接続には平文 HTTP チケットを一切発行しない (INV-MED-001)",
    group: "トランスポート強制分離",
  },
  local_ticket_rejected_when_proxied: {
    label: "プロキシ/非ループバック接続での local チケット利用を拒否する",
    group: "トランスポート強制分離",
  },
  proxied_connection_classified_remote: {
    label: "プロキシヘッダ付き接続は常に remote に分類される",
    group: "トランスポート強制分離",
  },
  harvest_excludes_preexisting_unchanged: {
    label: "検証 Harvester は事前マニフェストと同一の既存ファイルを除外する (INV-MED-002)",
    group: "検証メディア生成証明",
  },
  isNewlyCreatedOrModified_eq_true_iff: {
    label: "新規作成または SHA-256 変化ファイルのみ回収対象と判定する",
    group: "検証メディア生成証明",
  },
  untrusted_media_zero_network_before_reveal: {
    label: "untrusted メディアはユーザー明示操作までネットワーク取得ゼロ (INV-MED-003)",
    group: "Untrusted メディア保護",
  },
  cas_unlink_preserves_live_references_and_streams: {
    label: "CAS unlink は Lease・配信ストリーム・DB 参照・Evict 確定を厳格保護する",
    group: "CAS GC / Unlink 安全性",
  },
};

const BRANCH_LABELS = {
  root: {
    label: "5つの Phase 9 Media Artifact 中核不変条件へ分解",
    detail:
      "INV-MED-001 E2EE 非発行・プロキシ local 拒否・INV-MED-002 マニフェスト差分・INV-MED-003 ゼロプリフェッチ・CAS Unlink 保護",
  },
  "root.0": {
    label: "E2EE チケット非発行定理を適用",
    detail: "e2ee_never_issues_plaintext_ticket",
  },
  "root.1": {
    label: "プロキシ接続での local チケット拒否定理を適用",
    detail: "local_ticket_rejected_when_proxied",
  },
  "root.2": {
    label: "事前マニフェスト差分による既存ファイル除外定理を適用",
    detail: "harvest_excludes_preexisting_unchanged",
  },
  "root.3": {
    label: "untrusted ゼロプリフェッチ定理を適用",
    detail: "untrusted_media_zero_network_before_reveal",
  },
  "root.4": {
    label: "CAS unlink ライブ参照・ストリーム保護定理を適用",
    detail: "cas_unlink_preserves_live_references_and_streams",
  },
};

const CASE_LABELS = {
  "root.0": "INV-MED-001 E2EE 境界",
  "root.1": "プロキシ local 拒否",
  "root.2": "INV-MED-002 回収差分",
  "root.3": "INV-MED-003 ゼロ通信",
  "root.4": "CAS Unlink 保護",
};

export const title = {
  lemmas:
    "Phase 9 Media Delivery・Provenance・CAS Unlink の補題構成（MediaDeliveryAndProvenance.lean）",
  proof: "Phase 9 Media Artifact 統合安全契約 証明ツリー（mediaDeliveryAndProvenance_invariants）",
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
