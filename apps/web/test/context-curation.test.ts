import { fileURLToPath } from "node:url";
import type { SharedContextState } from "@anyprojects/contracts";
import { renderToString } from "solid-js/web";
import { createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { expect, it } from "vitest";
import { contextForProject } from "../src/project-activity.js";

it("整理案・退役・Undo を日英で表示し、検索と別プロジェクトから退役項目を除外する", async () => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [solidPlugin({ ssr: true })],
  });
  try {
    const { SharedContextPanel, searchProjectContext } = await server.ssrLoadModule(
      "/src/components/SharedContextPanel.tsx",
    );
    const { setLocalePreference, t } = await server.ssrLoadModule("/src/i18n/index.ts");
    const projectId = "project";
    const entry = {
      id: "one",
      projectId,
      title: "Decision",
      body: "Important",
      createdAt: 1,
      authorRole: "user",
      docName: "decisions",
      versionAdded: 1,
      sourceThreadId: null,
    } as const;
    const context: SharedContextState = {
      entries: [
        entry,
        { ...entry, id: "two", status: "retired", retiredReason: "implemented", title: "Hidden" },
      ],
      proposals: [],
      overallVersion: 2,
      docs: {},
      curationProposals: [
        {
          id: "batch",
          projectId,
          proposerThreadId: "coord",
          summary: "Distill",
          baseVersion: 2,
          expectedArchVersion: 0,
          status: "pending",
          createdAt: 1,
          sectionUpserts: [{ sectionId: "rule", heading: "Rule", body: "New rule" }],
          entryRetirements: [
            { entryId: "one", reason: "absorbed", absorbedInto: "architecture#rule" },
          ],
        },
      ],
    };
    expect(contextForProject(context, "another").curationProposals).toBeUndefined();
    expect(searchProjectContext(context, "Hidden")).toEqual([]);
    const render = (state: SharedContextState) =>
      renderToString(() =>
        SharedContextPanel({
          sharedContext: contextForProject(state, projectId),
          selectedDoc: "decisions",
          threads: {},
          isConnected: true,
          reviewProposals: false,
        }),
      );
    for (const lang of ["ja", "en"]) {
      setLocalePreference(lang);
      const html = render(context);
      expect(t("Tasks")).toBe("Tasks");
      expect(t("Context")).toBe("Context");
      expect(html).toContain(lang === "ja" ? "一括採用" : "Accept curation");
      expect(html).toContain(lang === "ja" ? "却下" : "Reject");
      expect(html).toContain(lang === "ja" ? "Context を整理" : "Review &amp; Distill Context");
      expect(html).not.toMatch(/Approve|Deny|承認|拒否/);
      for (const label of [
        "data-toggle-retired-entries",
        "data-accept-curation",
        "data-reject-curation",
        "data-curate-context-trigger",
        "architecture#rule",
        "New rule",
      ])
        expect(html).toContain(label);
      const accepted = render({
        ...context,
        curationProposals:
          context.curationProposals?.map((p) => ({
            ...p,
            status: "accepted" as const,
            appliedCurationId: "applied",
          })) ?? [],
        latestAppliedCuration: {
          id: "applied",
          proposalId: "batch",
          summary: "Distill",
          overallVersion: 3,
          revertedAtVersion: null,
          createdAt: 3,
          inverseOps: { previousSections: [], previousEntries: [entry] },
        },
      });
      expect(accepted).toContain("data-revert-curation");
      expect(accepted).toContain(lang === "ja" ? "元に戻す" : "Undo");
      expect(accepted).not.toContain("data-accept-curation");
    }
  } finally {
    await server.close();
  }
});
