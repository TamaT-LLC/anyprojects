import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { readArtifact, scanCatalog } from "../src/verification/catalog.js";

it("機能一覧の12文書を日本語版と対応付ける", async () => {
  const { ui } = await scanCatalog({ root: resolve(import.meta.dirname, "../../.."), repoId: "r" });
  const maps = ui.filter((m) => m.id.startsWith("verification/feature-map/"));
  expect(maps).toHaveLength(12);
  for (const m of maps) {
    expect(m.reportJaPath).toBe(m.id.replace("feature-map/", "feature-map/ja/"));
    expect(m.titleJa).toBeTruthy();
  }
});

it("翻訳の有無を検出し、重複とシンボリックリンクを除外する", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "catalog-ja-"));
  try {
    const bomb = "verification/bombadil/README.md";
    const map = "verification/feature-map/README.md";
    const ja = "verification/bombadil/README.ja.md";
    for (const dir of ["bombadil", "feature-map/ja", "lean", "tla"])
      await mkdir(join(root, "verification", dir), { recursive: true });
    for (const path of [bomb, map, map.replace(".md", ".ja.md")])
      await writeFile(join(root, path), "# English");
    const scan = async () => (await scanCatalog({ root, repoId: "r" })).ui;
    expect((await scan()).map((i) => i.reportJaPath)).toEqual([undefined, undefined]);
    for (const layer of ["lean", "tla", "bombadil"]) {
      const path = ja.replace("bombadil", layer);
      await writeFile(join(root, path), "# ガイド");
      expect(await readArtifact(root, path)).toBe("# ガイド");
    }
    await symlink(join(root, ja), join(root, "verification/feature-map/ja/README.md"));
    const items = await scan();
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.id === bomb)).toMatchObject({ titleJa: "ガイド", reportJaPath: ja });
    expect(items.find((i) => i.id === map)?.reportJaPath).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
