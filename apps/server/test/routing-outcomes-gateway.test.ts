import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  GLOBAL_SCOPE,
  isClientFrameAllowedForAuthContext,
  type Project,
  type RoutingOutcome,
  type ServerFrame,
} from "@anyprojects/contracts";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { summarizeRecentRoutingOutcomes } from "../src/orchestrator/routing-recommendations.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { WsGateway } from "../src/ws/gateway.js";

type Reply = Extract<ServerFrame, { t: "routingOutcomes" }>;

function outcome(id: string, projectId: string): RoutingOutcome {
  return {
    id,
    projectId,
    repoId: null,
    threadId: id,
    slot: "implement",
    profileId: "impl-codex-high",
    engine: "codex",
    family: "openai",
    firstPassVerified: true,
    repairAttempts: 0,
    finalVerified: true,
    adopted: false,
    arenaGroupId: null,
    recordedAt: 1,
    actualModel: "gpt-6",
    actualEffort: "high",
  };
}

it("Routing の実績は購読中の表示可能なプロジェクトだけに返し、スナップショットには含めない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ap-routing-outcomes-"));
  const db = new MainDb(join(dir, "main.db"));
  const queue = new CommandQueue({ mainDb: db, eventSink: new EventSink(db) });
  const gateway = new WsGateway({
    dataDir: dir,
    epoch: "routing",
    mainDb: db,
    commandQueue: queue,
    port: 0,
  });
  let socket: WebSocket | undefined;
  try {
    for (const id of ["p", "other"])
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: id,
          repoId: `repo-${id}`,
          primaryThreadId: `coord-${id}`,
          name: id,
          rootPath: `/tmp/routing-outcomes-${id}`,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
    const outcomes = queue.getState().routingOutcomes as Record<string, RoutingOutcome>;
    outcomes["a"] = outcome("a", "p");
    outcomes["b"] = outcome("b", "other");

    await gateway.start();
    const client = new WebSocket(gateway.wsUrl);
    socket = client;
    const frames: ServerFrame[] = [];
    client.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    await once(client, "open");
    const send = (frame: object) => client.send(JSON.stringify(frame));
    let sequence = 0;
    const request = async (projectId: string) => {
      sequence += 1;
      const requestId = `request-${sequence}`;
      send({ t: "requestRoutingOutcomes", requestId, projectId });
      return vi.waitFor(() => {
        const reply = frames.find(
          (frame): frame is Reply => frame.t === "routingOutcomes" && frame.requestId === requestId,
        );
        if (!reply) throw new Error("応答がない");
        expect(reply.projectId).toBe(projectId);
        return reply.summary;
      });
    };

    expect(await request("p")).toBeNull();
    send({ t: "subscribe", projectId: "p", liveThreads: [] });
    const summary = await request("p");
    expect(summary).toEqual(summarizeRecentRoutingOutcomes([outcome("a", "p")], "p"));
    expect(summary?.slots[0]).toMatchObject({ slot: "implement", sampleSize: 1 });
    for (const projectId of ["other", GLOBAL_SCOPE, CHAT_SCOPE, "missing", "__proto__"])
      expect(await request(projectId)).toBeNull();
    expect(JSON.stringify(frames.filter(({ t }) => t === "snapshot"))).not.toContain("gpt-6");

    send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
    expect(await request(CHAT_SCOPE)).toBeNull();
    expect(await request("p")).toBeNull();

    // 横断表示用の名前と同じ ID のプロジェクトがあり、購読できても返さない。
    const projects = queue.getState().projects as Record<string, Project>;
    for (const scope of [GLOBAL_SCOPE, CHAT_SCOPE]) {
      projects[scope] = { ...(projects["p"] as Project), id: scope };
      outcomes[scope] = outcome(scope, scope);
      send({ t: "subscribe", projectId: scope, liveThreads: [] });
      expect(await request(scope)).toBeNull();
      delete projects[scope];
      delete outcomes[scope];
    }

    // 形式が不正な要求には応答しない。
    const before = frames.filter(({ t }) => t === "routingOutcomes").length;
    send({ t: "requestRoutingOutcomes", requestId: "", projectId: "p" });
    send({ t: "requestRoutingOutcomes", requestId: "no-project" });
    send({ t: "subscribe", projectId: "p", liveThreads: [] });
    expect(await request("p")).not.toBeNull();
    expect(frames.filter(({ t }) => t === "routingOutcomes")).toHaveLength(before + 1);

    await queue.enqueue({
      source: "external",
      command: {
        type: "ManageLibraryItem",
        projectId: "p",
        target: { kind: "project" },
        action: { kind: "archive" },
        expectedVersion: 0,
      },
    });
    expect(await request("p")).toBeNull();
  } finally {
    socket?.terminate();
    await gateway.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("Routing の実績は supervisor の端末からも閲覧できる", () => {
  const frame = { t: "requestRoutingOutcomes", requestId: "r", projectId: "p" } as const;
  for (const scope of ["full", "supervisor"] as const)
    expect(
      isClientFrameAllowedForAuthContext(frame, {
        mode: "remote",
        deviceId: "d",
        deviceName: "device",
        scope,
      }),
    ).toBe(true);
});
