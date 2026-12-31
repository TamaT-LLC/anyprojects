import { resolve } from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vitest";

async function runBrowserBundle<T>(code: string): Promise<T> {
  const webRoot = resolve(import.meta.dirname, "..");
  const entryId = "\0perf-reactivity-entry";
  const built = await build({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "virtual-perf-reactivity",
        enforce: "pre",
        resolveId(id) {
          if (id === "virtual:perf-reactivity-entry") return entryId;
          return null;
        },
        load(id) {
          if (id === entryId) return code;
          return null;
        },
      },
    ],
    build: {
      write: false,
      target: "esnext",
      minify: false,
      rollupOptions: {
        input: "virtual:perf-reactivity-entry",
        preserveEntrySignatures: "exports-only",
        output: { format: "es" },
      },
    },
  });
  const output = Array.isArray(built) ? built[0] : built;
  const chunk = output && "output" in output ? output.output[0] : undefined;
  if (!chunk || !("code" in chunk)) {
    throw new Error("Failed to build browser reactivity test bundle");
  }
  const url = `data:text/javascript;base64,${Buffer.from(chunk.code, "utf8").toString("base64")}`;
  const mod = (await import(url)) as { run: () => T };
  return mod.run();
}

describe("Web SolidJS reactivity optimizations", () => {
  it("avoids recomputing projectActivity on unrelated threadSummaries mutations under browser SolidJS Store", async () => {
    const result = await runBrowserBundle<{
      readonly runsAfterInit: number;
      readonly runsAfterUnrelated: number;
      readonly runsAfterRestartFlag: number;
      readonly restartFlagSeen: boolean;
      readonly runsAfterSurface: number;
      readonly pendingInteractiveCount: number;
      readonly runsAfterTitleChange: number;
      readonly updatedTitle: string | undefined;
      readonly runsAfterUntrustedChange: number;
      readonly updatedSurfaceUntrusted: boolean | undefined;
    }>(`
      import { batch, createMemo, createRoot } from "solid-js";
      import { createStore } from "solid-js/store";
      import {
        areActivityThreadSummariesEqual,
        pickActivityThreadSummaries,
        projectActivity,
      } from "/src/project-activity.ts";

      function makeSummary(overrides) {
        return {
          projectId: "proj-1",
          role: "worker",
          origin: "spawned",
          title: "Thread " + overrides.id,
          preferredEngine: "codex",
          status: "running",
          remindAt: null,
          worktreeBranch: null,
          arenaGroupId: null,
          reviewOfThreadId: null,
          modelFamily: "openai",
          executionModel: null,
          pendingPrivilegedCount: 0,
          pendingPermissionCount: 0,
          pendingInteractiveCount: 0,
          pendingElicitationCount: 0,
          conflictCount: 0,
          updatedAt: 1000,
          ...overrides,
        };
      }

      export function run() {
        return createRoot((dispose) => {
          try {
            const [store, setStore] = createStore({
              projectId: "proj-1",
              threadSummaries: {
                "th-1": makeSummary({ id: "th-1", projectId: "proj-1", updatedAt: 100 }),
                "th-other": makeSummary({ id: "th-other", projectId: "proj-2", updatedAt: 100 }),
              },
            });

            const scopedSummaries = createMemo(
              () => pickActivityThreadSummaries(store.threadSummaries, store.projectId),
              undefined,
              { equals: areActivityThreadSummariesEqual },
            );

            let activityRuns = 0;
            const activity = createMemo(() => {
              activityRuns += 1;
              return projectActivity({
                projectId: store.projectId,
                threads: [],
                threadSummaries: scopedSummaries(),
                tasks: [],
                arenas: [],
                proposals: [],
                permissions: [],
                failovers: [],
              });
            });

            activity();
            const runsAfterInit = activityRuns;

            // Unrelated updates on another project or non-activity fields must NOT recompute projectActivity
            setStore("threadSummaries", "th-other", "updatedAt", 200);
            setStore("threadSummaries", "th-other", "interruptedByRestart", true);
            setStore("threadSummaries", "th-1", "updatedAt", 300);
            setStore("threadSummaries", "th-1", "status", "completed");
            activity();
            const runsAfterUnrelated = activityRuns;

            // Relevant activity change (interruptedByRestart on active project's worker) MUST recompute
            setStore("threadSummaries", "th-1", "interruptedByRestart", true);
            const restartFlagSeen = Boolean(activity().threadSummaries?.["th-1"]?.interruptedByRestart);
            const runsAfterRestartFlag = activityRuns;

            // Pending interactive surface change MUST recompute
            batch(() => {
              setStore("threadSummaries", "th-1", "pendingInteractiveCount", 1);
              setStore("threadSummaries", "th-1", "pendingInteractive", [
                {
                  kind: "htmlArtifact",
                  artifactKind: "interactive",
                  id: "art-1",
                  projectId: "proj-1",
                  threadId: "th-1",
                  turnId: "turn-1",
                  title: "Form",
                  byteLength: 64,
                  sha256: "abc",
                  untrusted: false,
                  surfaceId: "surf-1",
                  revision: 1,
                  ordinal: 1,
                  createdAt: 1000,
                },
              ]);
            });
            const pendingInteractiveCount = activity().pendingInteractiveCount;
            const runsAfterSurface = activityRuns;

            // Title change on a thread with pending interactive surface MUST recompute (used by InspectorInboxPanel)
            setStore("threadSummaries", "th-1", "title", "Renamed Worker");
            const updatedTitle = activity().threadSummaries?.["th-1"]?.title;
            const runsAfterTitleChange = activityRuns;

            // Untrusted flag change on a pending interactive surface MUST recompute (used by InspectorInboxPanel warning badge)
            setStore("threadSummaries", "th-1", "pendingInteractive", 0, "untrusted", true);
            const updatedSurfaceUntrusted = activity().pendingInteractive[0]?.untrusted;
            const runsAfterUntrustedChange = activityRuns;

            return {
              runsAfterInit,
              runsAfterUnrelated,
              runsAfterRestartFlag,
              restartFlagSeen,
              runsAfterSurface,
              pendingInteractiveCount,
              runsAfterTitleChange,
              updatedTitle,
              runsAfterUntrustedChange,
              updatedSurfaceUntrusted,
            };
          } finally {
            dispose();
          }
        });
      }
    `);

    expect(result).toEqual({
      runsAfterInit: 1,
      runsAfterUnrelated: 1,
      runsAfterRestartFlag: 2,
      restartFlagSeen: true,
      runsAfterSurface: 3,
      pendingInteractiveCount: 1,
      runsAfterTitleChange: 4,
      updatedTitle: "Renamed Worker",
      runsAfterUntrustedChange: 5,
      updatedSurfaceUntrusted: true,
    });
  });

  it("keeps timelineGroups reference stable during streaming text chunks and regroups silent turns accurately", async () => {
    const result = await runBrowserBundle<{
      readonly initialKeys: readonly string[];
      readonly sameRefAfter50Chunks: boolean;
      readonly groupReadsAfter50Chunks: number;
      readonly silentKeys: readonly string[];
      readonly silentGroupItems: readonly string[];
    }>(`
      import { createMemo, createRoot, createSignal } from "solid-js";
      import { createStore } from "solid-js/store";
      import { createTimelineModel } from "/src/components/chat-timeline/timeline-model.ts";
      import { projectActivity } from "/src/project-activity.ts";

      export function run() {
        return createRoot((dispose) => {
          try {
            const [timelineVersion, setTimelineVersion] = createSignal(1);
            const [store, setStore] = createStore({
              itemIds: ["m1", "m2"],
              items: {
                m1: {
                  kind: "message",
                  id: "m1",
                  threadId: "th-1",
                  turnId: "turn-1",
                  role: "user",
                  status: "complete",
                  text: "Hello",
                  ordinal: 0,
                  createdAt: 1,
                },
                m2: {
                  kind: "message",
                  id: "m2",
                  threadId: "th-1",
                  turnId: "turn-1",
                  role: "assistant",
                  status: "streaming",
                  text: "Hi",
                  ordinal: 1,
                  createdAt: 2,
                },
              },
              turns: {
                "turn-1": {
                  id: "turn-1",
                  threadId: "th-1",
                  engineSessionId: null,
                  triggerKind: "user",
                  trustLevel: "trusted",
                  status: "streaming",
                  ordinal: 1,
                  startedAt: 1,
                  endedAt: null,
                  startCheckpointRef: null,
                  endCheckpointRef: null,
                  errorKind: null,
                  errorDetail: null,
                },
              },
            });

            const thread = {
              id: "th-1",
              projectId: "proj-1",
              role: "coordinator",
              origin: "primary",
              title: "Main",
              preferredEngine: "claude",
              preferredModel: null,
              preferredEffort: null,
              status: "running",
              permissionMode: null,
              readOnly: false,
              requiresWorktree: false,
              remindAt: null,
              remindNote: null,
              finishSummary: null,
              finishNextSteps: null,
              latestCheckpointSummary: null,
              latestCheckpointRef: null,
              conflictThreadIds: [],
              revision: 1,
              createdAt: 1,
              updatedAt: 1,
            };

            const emptyActivity = projectActivity({
              projectId: "proj-1",
              threads: [thread],
              tasks: [],
              arenas: [],
              proposals: [],
              permissions: [],
              failovers: [],
            });

            const model = createTimelineModel({
              thread,
              get itemIds() {
                return store.itemIds;
              },
              items: store.items,
              turns: store.turns,
              get timelineVersion() {
                return timelineVersion();
              },
              activity: emptyActivity,
              permissions: [],
              engineCircuits: {},
              circuitNowMs: 1000,
              safeMode: { active: false, reason: null, crashCount: 0, since: null },
              autonomousPaused: false,
              autonomousTurnsSinceUser: 0,
              autonomousPauseReason: null,
              isConnected: true,
              pendingMessageIds: new Set(),
              onSendPrompt: () => {},
              onCancelTurn: () => {},
              onOpenTour: () => {},
              onResolvePermission: () => {},
            });

            let groupReads = 0;
            const observedKeys = createMemo(() => {
              groupReads += 1;
              return model.timelineGroups().keys;
            });

            const initialKeys = observedKeys();

            // Simulate 50 streaming delta chunks mutating items.m2.text
            for (let i = 0; i < 50; i += 1) {
              setStore("items", "m2", "text", "Hi chunk " + i);
            }
            const afterChunksKeys = observedKeys();
            const sameRefAfter50Chunks = afterChunksKeys === initialKeys;
            const groupReadsAfter50Chunks = groupReads;

            // Marking a turn silent MUST regroup properly even without bumping timelineVersion
            setStore("turns", "turn-1", "disposition", "silent");
            const silentKeys = [...observedKeys()];
            const silentGroupItems = [
              ...(model.timelineGroups().groups.get("silent:m1")?.get("turn-1") ?? []),
            ];

            return {
              initialKeys: [...initialKeys],
              sameRefAfter50Chunks,
              groupReadsAfter50Chunks,
              silentKeys,
              silentGroupItems,
            };
          } finally {
            dispose();
          }
        });
      }
    `);

    expect(result).toEqual({
      initialKeys: ["m1", "m2"],
      sameRefAfter50Chunks: true,
      groupReadsAfter50Chunks: 1,
      silentKeys: ["silent:m1"],
      silentGroupItems: ["m1", "m2"],
    });
  });
});
