const labels = {
  spaceSafety_invariants: "Space 統合安全契約",
  glb_policy_rejects_any_uri_and_non_vrm: "URI・範囲・骨格",
  avatar_cas_strictly_local_only: "ローカル限定",
  stable_slots_preserve_active_positions: "座標保持と割当の一意性",
  folder_lock_projection_redacts_paths_and_hidden_threads: "フォルダ秘匿",
  drawer_action_guard_blocks_project_or_gen_mismatch: "Host・Project・Thread・購読世代の6条件照合",
  render_loop_zero_fps_when_hidden_or_idle: "描画停止",
  reserve_spec: "既存席の衝突解消",
  fill_spec: "空席割当の一意性",
};
export const title = { lemmas: "Space の安全性を支える補題", proof: "Space 統合安全契約" };
export function lemma(info) {
  return { label: labels[info.shortName], group: "Space" };
}
const names = Object.keys(labels);
export function caseLabel(_tag, info) {
  return labels[names[Number(info.id.split(".")[1]) + 1]];
}
export function branch(info) {
  const name = info.id === "root" ? names[0] : names[Number(info.id.split(".")[1]) + 1];
  return { label: labels[name], detail: name };
}
