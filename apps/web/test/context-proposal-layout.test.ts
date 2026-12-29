import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SharedContextState, Thread } from "@anyprojects/contracts";
import tailwindcss from "@tailwindcss/vite";
import { renderToString } from "solid-js/web";
import { build, createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { expect, it } from "vitest";

const SCREENSHOT_TITLES = [
  "幅の狭い画面・低い画面での、タイトル・リザルト・次章予告の収め方",
  "npm test は、全件合格でも終了コード 1 になることがある (Vitest の後処理)",
  "最後の一撃の決着・FEVER の保留・予告音・図鑑の並びの決まり (5-A)",
] as const;

const chrome =
  process.env.CHROME_PATH ??
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/google-chrome");

function buildFixture(): {
  readonly sharedContext: SharedContextState;
  readonly threads: Record<string, Thread>;
} {
  const projectId = "proj-layout";
  const workerId = "worker-layout";
  const now = 1_700_000_000_000;
  return {
    sharedContext: {
      overallVersion: 5,
      docs: {
        goal: { projectId, docName: "goal", version: 1, sections: [], updatedAt: now },
        architecture: {
          projectId,
          docName: "architecture",
          version: 1,
          sections: [],
          updatedAt: now,
        },
        decisions: { projectId, docName: "decisions", version: 2, sections: [], updatedAt: now },
        discoveries: {
          projectId,
          docName: "discoveries",
          version: 1,
          sections: [],
          updatedAt: now,
        },
      },
      entries: [
        {
          id: "entry-active",
          projectId,
          docName: "decisions",
          title: "決定タイトル",
          body: "詳細本文",
          createdAt: now,
          authorRole: "worker",
          versionAdded: 2,
          sourceThreadId: workerId,
        },
        {
          id: "entry-retired",
          projectId,
          docName: "decisions",
          title: "退役済みタイトル",
          body: "すごく長いURLや識別子_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          createdAt: now,
          authorRole: "coordinator",
          versionAdded: 1,
          sourceThreadId: null,
          status: "retired",
          retiredReason: "absorbed",
          absorbedInto:
            "architecture#very-long-section-identifier-that-should-wrap-cleanly-without-overflow",
        },
      ],
      proposals: [
        {
          id: "prop-pending-1",
          projectId,
          workerThreadId: workerId,
          targetDoc: "discoveries",
          title: "未レビューの非常に長い日本語の提案タイトルがカード幅を突き抜けないことの確認",
          body: "提案本文",
          status: "pending",
          createdAt: now + 4,
        },
        {
          id: "prop-reviewed-1",
          projectId,
          workerThreadId: workerId,
          targetDoc: "discoveries",
          title: SCREENSHOT_TITLES[0],
          body: "本文1",
          status: "accepted",
          createdAt: now + 3,
        },
        {
          id: "prop-reviewed-2",
          projectId,
          workerThreadId: workerId,
          targetDoc: "discoveries",
          title: SCREENSHOT_TITLES[1],
          body: "本文2",
          status: "accepted",
          createdAt: now + 2,
        },
        {
          id: "prop-reviewed-3",
          projectId,
          workerThreadId: workerId,
          targetDoc: "decisions",
          title: SCREENSHOT_TITLES[2],
          body: "本文3",
          status: "rejected",
          createdAt: now + 1,
        },
      ],
    },
    threads: {
      [workerId]: {
        id: workerId,
        projectId,
        role: "worker",
        origin: "spawned",
        arenaGroupId: null,
        parentThreadId: null,
        forkFromSeq: null,
        title: "とても長いワーカー名_worker-with-a-very-long-thread-title-for-narrow-panel-check",
        preferredEngine: "codex",
        preferredModel: null,
        preferredEffort: null,
        status: "idle",
        readOnly: false,
        remindAt: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: null,
        conflictThreadIds: [],
        revision: 1,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

it("SharedContextPanel の提案カード・バッジ・エントリに折返しと横はみ出し防止クラスが設定される", async () => {
  const uiCss = readFileSync(
    fileURLToPath(new URL("../src/components/ui/ui.css", import.meta.url)),
    "utf8",
  );
  const badgeBlock = uiCss.match(/\.ap-ui-badge\s*\{[^}]*\}/)?.[0] ?? "";
  expect(badgeBlock).toContain("align-items: center;");
  expect(badgeBlock).toContain("flex-shrink: 0;");
  expect(badgeBlock).toContain("white-space: nowrap;");

  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [solidPlugin({ ssr: true })],
  });
  try {
    const { SharedContextPanel } = await server.ssrLoadModule(
      "/src/components/SharedContextPanel.tsx",
    );
    const { setLocalePreference } = await server.ssrLoadModule("/src/i18n/index.ts");
    setLocalePreference("ja");
    const { sharedContext, threads } = buildFixture();
    const html = renderToString(() =>
      SharedContextPanel({
        sharedContext,
        selectedDoc: "decisions",
        threads,
        isConnected: true,
        reviewProposals: true,
      }),
    );

    expect(html).toContain('data-proposal-id="prop-pending-1"');
    expect(html).toContain('data-proposal-status="pending"');
    expect(html).toContain('data-proposal-id="prop-reviewed-1"');
    expect(html).toContain('data-proposal-status="accepted"');
    expect(html).toContain('data-proposal-id="prop-reviewed-3"');
    expect(html).toContain('data-proposal-status="rejected"');
    expect(html).toContain("line-clamp-2 break-words text-xs leading-snug");
    expect(html).toContain("shrink-0 whitespace-nowrap font-mono text-xs uppercase");
    expect(html).toContain("min-w-0 max-w-full truncate font-mono text-xs");
    expect(html).toContain('class="break-all"');
    expect(html).toContain("whitespace-pre-wrap break-words");
  } finally {
    await server.close();
  }
});

it.skipIf(!existsSync(chrome))(
  "320px 幅の日本語 SharedContextPanel で提案カードがはみ出さず 採用済み バッジが1行で描画される",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "context-proposal-layout-"));
    try {
      const fixture = buildFixture();
      const entry = join(dir, "harness.tsx");
      writeFileSync(
        entry,
        `
import "/src/styles.css";
import "/src/components/formal-verification.css";
import { render } from "solid-js/web";
import { setLocalePreference } from "/src/i18n/index.ts";
import { SharedContextPanel } from "/src/components/SharedContextPanel.tsx";
import { RoutingPatchTable } from "/src/components/RoutingPatchTable.tsx";
import { SystemStatusBar } from "/src/components/SystemStatusBar.tsx";
import { Badge } from "/src/components/ui/index.ts";

setLocalePreference("ja");
const fixture = ${JSON.stringify(fixture)};
const routingProject = {
  id: "proj-layout",
  name: "Layout Check",
  defaultCoordinatorEngine: "claude",
  defaultWorkerEngine: "codex",
  permissionMode: "standard",
  autoFailoverEnabled: false,
  maxConcurrentWorkers: 4,
  maxAutonomousTurns: 6,
  worktreeSetupScript: null,
  routingPreset: "balanced",
  requireIndependentReview: true,
  slotRouteOverrides: {
    impl: {
      engine: "claude",
      model: "custommodelid1234567890abcdefghij1234567890",
      effort: "high",
      onUnavailable: "strict",
      source: "user",
      note: "Pinned long unbroken custom model ID before patch",
      updatedAt: 1,
    },
  },
  createdAt: 1,
  updatedAt: 1,
};
const routingPatch = {
  source: "recommendation",
  updates: [
    {
      slot: "impl",
      target: {
        engine: "claude",
        model: "proposedcustommodelid9876543210zyxwvutsrqpon",
        effort: "xhigh",
        onUnavailable: "strict",
        note: "Proposed long unbroken custom model ID after patch",
      },
    },
  ],
};

const root = document.createElement("div");
root.style.width = "320px";
root.style.boxSizing = "border-box";
document.body.style.margin = "0";
document.body.appendChild(root);

const wideRoot = document.createElement("div");
wideRoot.style.width = "390px";
wideRoot.style.boxSizing = "border-box";
wideRoot.style.marginTop = "12px";
document.body.appendChild(wideRoot);

render(
  () => (
    <>
      <SharedContextPanel
        sharedContext={fixture.sharedContext}
        selectedDoc="decisions"
        threads={fixture.threads}
        isConnected={true}
        reviewProposals={true}
        onSelectDoc={() => {}}
        onToggleProposals={() => {}}
        onReviewContextProposal={() => {}}
      />
      <div class="fv-row" data-wrap-badge-row="true" style={{ width: "320px", "margin-top": "12px" }}>
        <Badge
          data-wrap-badge="true"
          tone="success"
          class="max-w-full shrink whitespace-normal break-words"
        >
          TurnContractAndSafety: dispatched/streaming turns always transition to TurnInterrupted on restart without re-sending
        </Badge>
      </div>
    </>
  ),
  root,
);

render(
  () => (
    <>
      <div data-routing-table-wrap="true" style={{ width: "360px" }}>
        <RoutingPatchTable patch={routingPatch as never} project={routingProject as never} />
      </div>
      <div data-status-bar-wrap="true" style={{ width: "390px", "margin-top": "12px" }}>
        <SystemStatusBar
          isRemoteSupervisor={true}
          remoteDeviceName="MacBook-Pro-Ultra-Long-Device-Name-2026"
          daemonStatus={null}
          isConnected={true}
          canCancelDrain={false}
          canForceInterrupt={false}
          onCancelDrain={() => {}}
          onForceInterrupt={() => {}}
        />
      </div>
    </>
  ),
  wideRoot,
);

const cards = Array.from(root.querySelectorAll("[data-proposal-id]")).map((card) => {
  const el = card as HTMLElement;
  const badge = el.querySelector(".ap-ui-badge") as HTMLElement | null;
  const titleEl = el.querySelector("[title]") as HTMLElement | null;
  const cardRect = el.getBoundingClientRect();
  const badgeRect = badge?.getBoundingClientRect();
  const titleRect = titleEl?.getBoundingClientRect();
  return {
    id: el.dataset.proposalId,
    status: el.dataset.proposalStatus,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    cardRight: Math.round(cardRect.right * 10) / 10,
    titleRight: titleRect ? Math.round(titleRect.right * 10) / 10 : null,
    badgeLeft: badgeRect ? Math.round(badgeRect.left * 10) / 10 : null,
    badgeRight: badgeRect ? Math.round(badgeRect.right * 10) / 10 : null,
    badgeHeight: badgeRect ? Math.round(badgeRect.height * 10) / 10 : null,
    badgeWhiteSpace: badge ? getComputedStyle(badge).whiteSpace : null,
    badgeText: badge?.textContent?.trim() ?? null,
  };
});

const wrapRow = root.querySelector('[data-wrap-badge-row="true"]') as HTMLElement;
const wrapBadge = root.querySelector('[data-wrap-badge="true"]') as HTMLElement;
const wrapCheck = {
  rowClientWidth: wrapRow.clientWidth,
  badgeScrollWidth: wrapBadge.scrollWidth,
  badgeWidth: Math.round(wrapBadge.getBoundingClientRect().width * 10) / 10,
  badgeWhiteSpace: getComputedStyle(wrapBadge).whiteSpace,
};

const routingCells = Array.from(
  wideRoot.querySelectorAll("[data-routing-patch-before], [data-routing-patch-after]"),
).map((cell) => {
  const el = cell as HTMLElement;
  const cellRect = el.getBoundingClientRect();
  const badges = Array.from(el.querySelectorAll(".ap-ui-badge")).map((b) => {
    const badgeEl = b as HTMLElement;
    const rect = badgeEl.getBoundingClientRect();
    return {
      text: badgeEl.textContent?.trim() ?? "",
      right: Math.round(rect.right * 10) / 10,
      scrollWidth: badgeEl.scrollWidth,
      clientWidth: badgeEl.clientWidth,
      whiteSpace: getComputedStyle(badgeEl).whiteSpace,
    };
  });
  return {
    kind: el.hasAttribute("data-routing-patch-before") ? "before" : "after",
    left: Math.round(cellRect.left * 10) / 10,
    right: Math.round(cellRect.right * 10) / 10,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    badges,
  };
});

const statusBar = wideRoot.querySelector('[data-remote-supervisor="true"]') as HTMLElement;
const statusBadge = statusBar.querySelector(".ap-ui-badge") as HTMLElement;
const statusBarCheck = {
  barRight: Math.round(statusBar.getBoundingClientRect().right * 10) / 10,
  badgeRight: Math.round(statusBadge.getBoundingClientRect().right * 10) / 10,
  barScrollWidth: statusBar.scrollWidth,
  barClientWidth: statusBar.clientWidth,
  badgeWhiteSpace: getComputedStyle(statusBadge).whiteSpace,
};

document.body.dataset.geometry = JSON.stringify({
  cards,
  wrapCheck,
  routingCells,
  statusBarCheck,
});
`,
      );

      await build({
        root: fileURLToPath(new URL("../", import.meta.url)),
        configFile: false,
        logLevel: "silent",
        resolve: { conditions: ["browser"] },
        plugins: [tailwindcss(), solidPlugin()],
        build: {
          outDir: dir,
          emptyOutDir: false,
          cssCodeSplit: false,
          rollupOptions: {
            input: entry,
            output: {
              format: "iife",
              entryFileNames: "harness.js",
              assetFileNames: "harness.[ext]",
            },
          },
        },
      });

      const page = join(dir, "index.html");
      writeFileSync(
        page,
        '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"></head><body><script src="./harness.js"></script></body></html>',
      );

      const html = execFileSync(
        chrome,
        [
          "--headless",
          "--no-first-run",
          "--disable-background-networking",
          "--window-size=400,900",
          `--user-data-dir=${join(dir, "profile")}`,
          "--dump-dom",
          pathToFileURL(page).href,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 },
      );

      const attrMatch = html.match(/data-geometry="([^"]+)"/);
      expect(attrMatch?.[1]).toBeTruthy();
      const decoded = (attrMatch?.[1] ?? "")
        .replaceAll("&quot;", '"')
        .replaceAll("&amp;", "&")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">");
      const geometry = JSON.parse(decoded) as {
        cards: Array<{
          id: string;
          status: string;
          scrollWidth: number;
          clientWidth: number;
          cardRight: number;
          titleRight: number | null;
          badgeLeft: number | null;
          badgeRight: number | null;
          badgeHeight: number | null;
          badgeWhiteSpace: string | null;
          badgeText: string | null;
        }>;
        wrapCheck: {
          rowClientWidth: number;
          badgeScrollWidth: number;
          badgeWidth: number;
          badgeWhiteSpace: string;
        };
        routingCells: Array<{
          kind: "before" | "after";
          left: number;
          right: number;
          scrollWidth: number;
          clientWidth: number;
          badges: Array<{
            text: string;
            right: number;
            scrollWidth: number;
            clientWidth: number;
            whiteSpace: string;
          }>;
        }>;
        statusBarCheck: {
          barRight: number;
          badgeRight: number;
          barScrollWidth: number;
          barClientWidth: number;
          badgeWhiteSpace: string;
        };
      };

      expect(geometry.cards).toHaveLength(4);
      expect(geometry.cards.map((c) => c.badgeText)).toEqual([
        "保留中",
        "採用済み",
        "採用済み",
        "却下済み",
      ]);
      for (const card of geometry.cards) {
        expect(card.clientWidth, `${card.id} rendered width`).toBeGreaterThan(200);
        expect(card.scrollWidth, `${card.id} horizontal overflow`).toBeLessThanOrEqual(
          card.clientWidth,
        );
        if (
          card.titleRight === null ||
          card.badgeLeft === null ||
          card.badgeRight === null ||
          card.badgeHeight === null
        ) {
          throw new Error(`${card.id} missing measured bounding boxes`);
        }
        expect(card.titleRight, `${card.id} title overlaps badge`).toBeLessThanOrEqual(
          card.badgeLeft + 0.5,
        );
        expect(card.badgeRight, `${card.id} badge exceeds card`).toBeLessThanOrEqual(
          card.cardRight + 0.5,
        );
        expect(card.badgeHeight, `${card.id} badge visible`).toBeGreaterThan(12);
        expect(card.badgeHeight, `${card.id} badge crushed vertically`).toBeLessThanOrEqual(26);
        expect(card.badgeWhiteSpace).toBe("nowrap");
      }

      expect(geometry.wrapCheck.badgeWhiteSpace).toBe("normal");
      expect(geometry.wrapCheck.badgeScrollWidth).toBeLessThanOrEqual(
        geometry.wrapCheck.rowClientWidth + 1,
      );
      expect(geometry.wrapCheck.badgeWidth).toBeLessThanOrEqual(
        geometry.wrapCheck.rowClientWidth + 1,
      );

      expect(geometry.routingCells).toHaveLength(2);
      const beforeCell = geometry.routingCells.find((c) => c.kind === "before");
      const afterCell = geometry.routingCells.find((c) => c.kind === "after");
      if (!beforeCell || !afterCell) {
        throw new Error("missing Before/After cells in RoutingPatchTable");
      }
      for (const cell of [beforeCell, afterCell]) {
        expect(cell.badges.length, `${cell.kind} badges count`).toBeGreaterThanOrEqual(2);
        expect(cell.scrollWidth, `${cell.kind} cell horizontal overflow`).toBeLessThanOrEqual(
          cell.clientWidth + 1,
        );
        for (const badge of cell.badges) {
          expect(badge.whiteSpace, `${cell.kind} badge "${badge.text}"`).toBe("normal");
          expect(
            badge.scrollWidth,
            `${cell.kind} badge "${badge.text}" inner horizontal overflow`,
          ).toBeLessThanOrEqual(badge.clientWidth + 1);
          expect(
            badge.right,
            `${cell.kind} badge "${badge.text}" overflowed cell`,
          ).toBeLessThanOrEqual(cell.right + 0.5);
        }
      }
      for (const badge of beforeCell.badges) {
        expect(
          badge.right,
          `before badge "${badge.text}" spilled into after cell`,
        ).toBeLessThanOrEqual(afterCell.left + 0.5);
      }

      expect(geometry.statusBarCheck.badgeWhiteSpace).toBe("normal");
      expect(geometry.statusBarCheck.badgeRight).toBeLessThanOrEqual(
        geometry.statusBarCheck.barRight + 0.5,
      );
      expect(geometry.statusBarCheck.barScrollWidth).toBeLessThanOrEqual(
        geometry.statusBarCheck.barClientWidth + 1,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  25000,
);
