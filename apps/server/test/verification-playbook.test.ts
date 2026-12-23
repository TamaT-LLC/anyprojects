import { expect, it } from "vitest";
import {
  getVerificationPlaybook,
  VERIFICATION_PLAYBOOK_LAYERS,
} from "../src/verification/playbook.js";

it("診断は読み取りに限定し、現在の件数と実装前の確認を優先する", () => {
  const all = getVerificationPlaybook({ phase: "assess" });
  for (const term of [
    "execute",
    "coordinator-ro",
    "Verify",
    "合意前",
    "見送り",
    "TLA+",
    "Lean 4",
    "Web UI",
  ])
    expect(all).toContain(term);
  const focused = getVerificationPlaybook({ phase: "assess", layer: "lean" });
  expect(focused).toContain("Lean 4");
  expect(focused).not.toContain("TLA+");
  expect(() => getVerificationPlaybook({ phase: "implement" })).toThrow();
});

it.each(VERIFICATION_PLAYBOOK_LAYERS)(
  "%s の検査器、成果物、ミューテーション実証を指定する",
  (layer) => {
    const text = getVerificationPlaybook({ phase: "implement", layer });
    const terms = {
      boundaries: ["@tamat-llc/depgraph", ".depgraph.toml", "biome.json", ".oxlintrc.json"],
      tla: ["Java", "TLC", "<Model>.cfg", "out/chart.mmd"],
      lean: ["Lean 4", "<Module>.lean", "proof.mmd", "非標準公理"],
      ui: ["Bombadil", "Chromium", "harness-server.mjs", "verification/feature-map", "UI screens"],
    };
    if (layer === "tla" || layer === "lean") {
      expect(text).toContain("pstack/skills/statechart/scripts/");
      expect(text).toContain("tools/statechart/statechart");
      expect(text).toContain("--out TMP");
      expect(text).toContain("out/* を未検証");
    }
    for (const term of [
      ...terms[layer],
      "Step 0",
      "未検証",
      "捏造",
      "biome-ignore",
      "プロダクトコード",
      "Exit 1",
      "Exit 2",
    ])
      expect(text).toContain(term);
  },
);
