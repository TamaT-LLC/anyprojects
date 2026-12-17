export const title = "Media Artifact CAS ライフサイクル・Lease・配信ストリーム保護・Eviction 順序";

export const colors = {
  取込とステージング: "blue",
  公開と配信中: "teal",
  退避確定: "orange",
  削除完了: "purple",
};

export function group(v) {
  if (v.casState === "evicted") {
    return "削除完了";
  }
  if (v.evictionEventRecorded) {
    return "退避確定";
  }
  if (v.casState === "published") {
    return "公開と配信中";
  }
  return "取込とステージング";
}

export function state(v) {
  if (v.casState === "absent") {
    return "未配置 (absent)";
  }
  if (v.casState === "staging") {
    return v.leaseCount > 0 ? "ステージング中 (Lease保持)" : "孤立ステージング (回収待ち)";
  }
  if (v.casState === "evicted") {
    return "物理削除完了 (evicted)";
  }
  if (v.evictionEventRecorded) {
    return "Evicted イベント確定済 (unlink待ち)";
  }
  if (v.activeStreams > 0) {
    return v.leaseCount > 0 ? "公開中 (Lease + 配信中)" : "公開中 (配信ストリーム保持)";
  }
  if (v.dbRefCount > 0) {
    return v.leaseCount > 0 ? "公開・参照中 (Lease保持)" : "公開・参照中 (待機)";
  }
  return v.leaseCount > 0 ? "公開直後 (DB記録前・Lease保持)" : "未参照公開 (GC候補)";
}

export function step(action) {
  switch (action) {
    case "BeginStageIngest":
      return "Lease取得＋Staging書込";
    case "AcquireLeaseOnPublished":
      return "重複Sha256 Lease取得";
    case "PublishStagedBlob":
      return "fsync＋原子的rename公開";
    case "CommitDurableRef":
      return "MediaArtifactsRecorded確定";
    case "ReleaseLease":
      return "Lease解放";
    case "CleanupOrphanStaging":
      return "孤立Staging削除";
    case "OpenDeliveryStream":
      return "配信ストリーム開始";
    case "CloseDeliveryStream":
      return "配信ストリーム終了";
    case "EvictPartialRef":
      return "一部参照Evict";
    case "RecordFinalEvictionEvent":
      return "MediaArtifactsEvicted確定";
    case "SweepOrphanPublished":
      return "孤立公開Blob退避確定";
    case "UnlinkEvictedBlob":
      return "再検証後unlink";
    case "DaemonCrash":
      return "デーモン異常終了";
    case "Done":
      return "終端維持";
    default:
      return action;
  }
}
