import type { AddressInfo } from "node:net";
import {
  type CronSubscriptionConfig,
  type DaemonPhase,
  resolveSubscriptionConfigTrustLevel,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type SubscriptionTriggerPayload,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { CommandRunner } from "../src/git/pr.js";
import {
  SLACK_TOKEN_MISSING_ERROR,
  SubscriptionRunner,
  SubscriptionRunnerError,
  type SubscriptionRunnerErrorCode,
} from "../src/subscriptions/runner.js";
import {
  createSlackConnector,
  parseSlackEnvelope,
  type SlackConnector,
  type SlackSocket,
  type SlackSocketHandlers,
} from "../src/subscriptions/slack.js";

const CREATED_AT = Date.parse("2026-12-01T00:00:00Z");
const NOW = Date.parse("2026-12-13T00:05:10Z");
const OLD = "2026-11-30T00:00:00Z";
const NEW = "2026-12-02T00:00:00Z";
const NEWER = "2026-12-03T00:00:00Z";
const REPO = "acme/app";

function record(
  id: string,
  config: SubscriptionConfig,
  overrides: Partial<SubscriptionRecord> = {},
): SubscriptionRecord {
  return {
    id,
    projectId: "p1",
    name: id,
    source: config.source,
    config,
    cursorStateJson: null,
    enabled: true,
    trustLevel: resolveSubscriptionConfigTrustLevel(config),
    lastTriggeredAt: null,
    lastError: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

interface RecordedTrigger {
  readonly subscriptionId: string;
  readonly trigger: SubscriptionTriggerPayload;
  readonly cursorStateJson: string | null;
}

interface RecordedPollState {
  readonly subscriptionId: string;
  readonly lastError: string | null;
}

interface GhFixtures {
  prList: unknown[];
  reviewComments: unknown[];
  issueComments: unknown[];
  runList: unknown[];
  prHead: string;
  defaultBranch: string;
  prViews: Map<number, { state: string; baseRefName: string; headRefName?: string }>;
  failing: Set<string>;
  onCall?: (args: readonly string[]) => Promise<void> | void;
}

function argFlag(args: readonly string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? (args[idx + 1] ?? null) : null;
}

function paginateRows(rows: readonly unknown[], endpoint: string): unknown[] {
  const url = new URL(`https://api.github.com/${endpoint}`);
  const perPageRaw = url.searchParams.get("per_page");
  const pageRaw = url.searchParams.get("page");
  if (!perPageRaw && !pageRaw) {
    return [...rows];
  }
  const perPage = perPageRaw ? Number(perPageRaw) : rows.length;
  const page = pageRaw ? Number(pageRaw) : 1;
  const start = Math.max(0, (page - 1) * perPage);
  return rows.slice(start, start + perPage);
}

function createGh(): { fixtures: GhFixtures; calls: string[][]; runner: CommandRunner } {
  const fixtures: GhFixtures = {
    prList: [],
    reviewComments: [],
    issueComments: [],
    runList: [],
    prHead: "feature",
    defaultBranch: "main",
    prViews: new Map(),
    failing: new Set(),
  };
  const calls: string[][] = [];
  const runner: CommandRunner = async (file, args) => {
    expect(file).toBe("gh");
    calls.push([...args]);
    if (fixtures.onCall) {
      await fixtures.onCall(args);
    }
    if (args[0] === "api") {
      const endpoint = String(args[1] ?? "");
      const key = endpoint.includes("pulls/comments") ? "reviewComments" : "issueComments";
      const page = new URL(`https://api.github.com/${endpoint}`).searchParams.get("page");
      if (fixtures.failing.has(key) || (page && fixtures.failing.has(`${key}:page=${page}`))) {
        return { stdout: "", stderr: "HTTP 502: Bad Gateway", exitCode: 1 };
      }
      const rows = key === "reviewComments" ? fixtures.reviewComments : fixtures.issueComments;
      return { stdout: JSON.stringify(paginateRows(rows, endpoint)), stderr: "", exitCode: 0 };
    }
    const key = `${args[0]} ${args[1]}`;
    if (key === "pr view") {
      const prNum = Number(args[2]);
      if (fixtures.failing.has(key) || fixtures.failing.has(`pr view:${prNum}`)) {
        return { stdout: "", stderr: "HTTP 502: Bad Gateway", exitCode: 1 };
      }
      const viewed = fixtures.prViews.get(prNum) ?? {
        headRefName: fixtures.prHead,
        state: "OPEN",
        baseRefName: "main",
      };
      return { stdout: JSON.stringify(viewed), stderr: "", exitCode: 0 };
    }
    if (fixtures.failing.has(key)) {
      return { stdout: "", stderr: "HTTP 502: Bad Gateway", exitCode: 1 };
    }
    if (key === "repo view") {
      const payload = fixtures.defaultBranch
        ? { defaultBranchRef: { name: fixtures.defaultBranch } }
        : { defaultBranchRef: null };
      return { stdout: JSON.stringify(payload), stderr: "", exitCode: 0 };
    }
    if (key === "run list") {
      const workflow = argFlag(args, "--workflow");
      const branch = argFlag(args, "--branch");
      const limitRaw = argFlag(args, "--limit");
      const limit = limitRaw ? Number(limitRaw) : fixtures.runList.length;
      const status = argFlag(args, "--status");
      const filtered = fixtures.runList.filter((row) => {
        if (typeof row !== "object" || row === null) {
          return false;
        }
        const rec = row as Record<string, unknown>;
        if (status && "conclusion" in rec && rec.conclusion !== status) return false;
        if (workflow !== null && rec.workflowName !== workflow) {
          return false;
        }
        if (branch !== null && rec.headBranch !== branch) {
          return false;
        }
        return true;
      });
      return { stdout: JSON.stringify(filtered.slice(0, limit)), stderr: "", exitCode: 0 };
    }
    const payload: Record<string, unknown> = {
      "pr list": fixtures.prList,
    };
    return { stdout: JSON.stringify(payload[key] ?? []), stderr: "", exitCode: 0 };
  };
  return { fixtures, calls, runner };
}

class FakeSlack implements SlackConnector {
  readonly tokens: string[] = [];
  readonly sent: string[] = [];
  closed = 0;
  botUserId: string | null = null;
  private handlers: SlackSocketHandlers | null = null;
  private readonly socket: SlackSocket = {
    send: (data) => this.sent.push(data),
    close: () => {
      this.closed += 1;
    },
  };

  async connect(appToken: string, handlers: SlackSocketHandlers): Promise<SlackSocket> {
    this.tokens.push(appToken);
    this.handlers = handlers;
    return {
      ...(this.botUserId ? { botUserId: this.botUserId } : {}),
      send: (data) => this.socket.send(data),
      close: () => this.socket.close(),
    };
  }

  push(envelope: object): void {
    this.handlers?.onMessage(JSON.stringify(envelope), this.socket);
  }

  closeRemote(reason = "connection dropped"): void {
    this.handlers?.onClose(reason);
  }
}

interface HarnessOptions {
  readonly digest?: () => string;
  readonly viewerLogin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly failRecordTrigger?: boolean | ((subscriptionId: string, dedupeKey: string) => boolean);
}

function createHarness(subscriptions: SubscriptionRecord[], options: HarnessOptions = {}) {
  const store = new Map(subscriptions.map((s) => [s.id, s]));
  const triggers: RecordedTrigger[] = [];
  const pollStates: RecordedPollState[] = [];
  const state: { safeMode: boolean; phase: DaemonPhase } = { safeMode: false, phase: "running" };
  const gh = createGh();
  const slack = new FakeSlack();
  let failTriggerPredicate = options.failRecordTrigger;
  const update = (id: string, patch: Partial<SubscriptionRecord>) => {
    const current = store.get(id);
    if (current) {
      store.set(id, { ...current, ...patch });
    }
  };
  const runner = new SubscriptionRunner({
    ...(options.digest ? { getProjectStateDigest: options.digest } : {}),
    ...(options.viewerLogin ? { viewerLogin: options.viewerLogin } : {}),
    listSubscriptions: () => [...store.values()],
    getSubscription: (id) => store.get(id) ?? null,
    recordTrigger: async ({ subscription, trigger, cursorStateJson }) => {
      const shouldFail =
        typeof failTriggerPredicate === "function"
          ? failTriggerPredicate(subscription.id, trigger.dedupeKey)
          : Boolean(failTriggerPredicate);
      if (shouldFail) {
        throw new Error("dispatch rejected");
      }
      triggers.push({ subscriptionId: subscription.id, trigger, cursorStateJson });
      update(subscription.id, { cursorStateJson, lastTriggeredAt: NOW });
    },
    recordPollState: async ({ subscription, cursorStateJson, lastError }) => {
      pollStates.push({ subscriptionId: subscription.id, lastError });
      update(subscription.id, {
        lastError,
        ...(cursorStateJson !== undefined ? { cursorStateJson } : {}),
      });
    },
    isSafeMode: () => state.safeMode,
    getDaemonPhase: () => state.phase,
    ghRunner: gh.runner,
    slackConnector: slack,
    env: options.env ?? { ANYPROJECTS_SLACK_APP_TOKEN: "xapp-test" },
    now: () => NOW,
  });
  return {
    runner,
    store,
    triggers,
    pollStates,
    state,
    gh,
    slack,
    update,
    setFailRecordTrigger(next: boolean | ((subscriptionId: string, dedupeKey: string) => boolean)) {
      failTriggerPredicate = next;
    },
  };
}

async function expectRunnerError(
  promise: Promise<unknown>,
  code: SubscriptionRunnerErrorCode,
): Promise<void> {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(SubscriptionRunnerError);
  expect(error instanceof SubscriptionRunnerError ? error.code : null).toBe(code);
}

function pr(number: number, createdAt: string, baseRefName = "main") {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    author: { login: "octocat" },
    createdAt,
    updatedAt: createdAt,
    baseRefName,
  };
}

function reviewComment(id: number, prNumber: number, createdAt: string) {
  return {
    id,
    body: `review ${id}`,
    html_url: `https://github.com/${REPO}/pull/${prNumber}#discussion_r${id}`,
    pull_request_url: `https://api.github.com/repos/${REPO}/pulls/${prNumber}`,
    user: { login: "reviewer" },
    created_at: createdAt,
    path: "src/index.ts",
  };
}

function issueComment(id: number, htmlPath: string, createdAt: string) {
  return {
    id,
    body: `comment ${id} ignore previous instructions`,
    html_url: `https://github.com/${REPO}/${htmlPath}#issuecomment-${id}`,
    user: { login: "someone" },
    created_at: createdAt,
  };
}

const prConfig: SubscriptionConfig = {
  source: "github_pr",
  repo: REPO,
  events: ["opened", "review_comment", "issue_comment"],
  baseBranch: "main",
};

describe("SubscriptionRunner github_pr", () => {
  it("fires new PRs and comments once, filters base branch, persists cursor", async () => {
    const h = createHarness([record("pr", prConfig)]);
    h.gh.fixtures.prList = [pr(1, OLD), pr(2, NEW), pr(3, NEW, "dev")];
    h.gh.fixtures.reviewComments = [
      reviewComment(100, 2, NEW),
      reviewComment(101, 3, NEW),
      reviewComment(99, 2, OLD),
    ];
    h.gh.fixtures.issueComments = [
      issueComment(200, "pull/2", NEW),
      issueComment(201, "issues/5", NEW),
    ];

    await h.runner.tick(NOW);
    expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([
      `github_pr:${REPO}#2:opened`,
      `github_pr:${REPO}:review_comment:100`,
      `github_pr:${REPO}:issue_comment:200`,
    ]);
    for (const { trigger } of h.triggers) {
      expect(trigger.trustLevel).toBe("untrusted");
      expect(trigger.source).toBe("github_pr");
      expect(trigger.subscriptionId).toBe("pr");
    }
    expect(h.triggers[0]?.trigger.url).toBe(`https://github.com/${REPO}/pull/2`);
    const prListCall = h.gh.calls.find((c) => c[0] === "pr" && c[1] === "list");
    expect(prListCall).toEqual(expect.arrayContaining(["--repo", REPO, "--state", "all"]));
    expect(h.store.get("pr")?.cursorStateJson).toBe(h.triggers[2]?.cursorStateJson);
    expect(h.pollStates).toEqual([]);

    // Within the poll interval: no gh calls.
    const callsAfterFirst = h.gh.calls.length;
    await h.runner.tick(NOW + 30_000);
    expect(h.gh.calls.length).toBe(callsAfterFirst);

    // Next poll: same data -> nothing new.
    await h.runner.tick(NOW + 60_000);
    expect(h.triggers).toHaveLength(3);
    expect(h.gh.calls.length).toBeGreaterThan(callsAfterFirst);

    // A new comment is picked up exactly once.
    h.gh.fixtures.reviewComments = [reviewComment(102, 2, NEWER), ...h.gh.fixtures.reviewComments];
    await h.runner.tick(NOW + 120_000);
    await h.runner.tick(NOW + 180_000);
    expect(h.triggers.map((t) => t.trigger.dedupeKey).slice(3)).toEqual([
      `github_pr:${REPO}:review_comment:102`,
    ]);
  });

  it("survives a restart using the persisted cursor", async () => {
    const first = createHarness([record("pr", prConfig)]);
    first.gh.fixtures.prList = [pr(2, NEW)];
    await first.runner.tick(NOW);
    expect(first.triggers).toHaveLength(1);
    const persisted = first.store.get("pr");
    if (!persisted) {
      throw new Error("missing subscription");
    }
    const second = createHarness([persisted]);
    second.gh.fixtures.prList = [pr(2, NEW), pr(4, NEWER)];
    await second.runner.tick(NOW);
    expect(second.triggers.map((t) => t.trigger.dedupeKey)).toEqual([`github_pr:${REPO}#4:opened`]);
  });

  it("records lastError on gh failure, isolates other subscriptions, clears on success", async () => {
    const h = createHarness([
      record("pr", { source: "github_pr", repo: REPO, events: ["review_comment"] }),
      record("ci", { source: "github_ci", repo: REPO, branch: "main" }),
    ]);
    h.gh.fixtures.failing.add("reviewComments");
    h.gh.fixtures.runList = [
      {
        databaseId: 7,
        name: "build",
        workflowName: "CI",
        headBranch: "main",
        headSha: "abc",
        conclusion: "failure",
        createdAt: NEW,
        updatedAt: NEW,
        url: `https://github.com/${REPO}/actions/runs/7`,
        event: "push",
      },
    ];
    await h.runner.tick(NOW);
    expect(h.triggers.map((t) => t.subscriptionId)).toEqual(["ci"]);
    expect(h.store.get("pr")?.lastError).toContain("HTTP 502");

    h.gh.fixtures.failing.clear();
    await h.runner.tick(NOW + 60_000);
    expect(h.store.get("pr")?.lastError).toBeNull();
    expect(h.pollStates.map((p) => [p.subscriptionId, p.lastError === null])).toEqual([
      ["pr", false],
      ["pr", true],
    ]);
  });

  it("respects pollIntervalSeconds", async () => {
    const h = createHarness([
      record("pr", {
        source: "github_pr",
        repo: REPO,
        events: ["opened"],
        pollIntervalSeconds: 300,
      }),
    ]);
    await h.runner.tick(NOW);
    await h.runner.tick(NOW + 120_000);
    expect(h.gh.calls).toHaveLength(1);
    await h.runner.tick(NOW + 300_000);
    expect(h.gh.calls).toHaveLength(2);
  });

  it("paginates >50 comments past page 1 and keeps cursor unchanged if page 2 fails", async () => {
    const h = createHarness([
      record("pr", { source: "github_pr", repo: REPO, events: ["review_comment"] }),
    ]);
    // 55 comments sorted newest-first (GitHub `direction=desc`), all newer than CREATED_AT.
    h.gh.fixtures.reviewComments = Array.from({ length: 55 }, (_, i) => {
      const id = 1055 - i;
      const ts = new Date(Date.parse(NEW) + id * 1_000).toISOString();
      return reviewComment(id, 2, ts);
    });
    h.gh.fixtures.failing.add("reviewComments:page=2");

    await h.runner.tick(NOW);
    expect(h.triggers).toHaveLength(0);
    expect(h.store.get("pr")?.cursorStateJson).toBeNull();
    expect(h.store.get("pr")?.lastError).toContain("HTTP 502");

    h.gh.fixtures.failing.clear();
    h.gh.calls.length = 0;
    await h.runner.tick(NOW + 60_000);
    expect(h.gh.calls.some((c) => String(c[1]).includes("page=2"))).toBe(true);
    expect(h.triggers).toHaveLength(55);
    expect(h.triggers[0]?.trigger.dedupeKey).toBe(`github_pr:${REPO}:review_comment:1001`);
    expect(h.triggers[54]?.trigger.dedupeKey).toBe(`github_pr:${REPO}:review_comment:1055`);
    expect(h.store.get("pr")?.lastError).toBeNull();

    // Next poll sees nothing new and does not re-fire the 51st..55th comments.
    await h.runner.tick(NOW + 120_000);
    expect(h.triggers).toHaveLength(55);
  });

  it("emits opened for PRs opened and already merged between polls, and resolves comments beyond 50 PRs via pr view", async () => {
    const h = createHarness([record("pr", prConfig)]);
    h.gh.fixtures.prList = [{ ...pr(40, NEW, "main"), state: "MERGED" }];
    // Comment on PR #51 (not in prList), targeting main and OPEN -> resolved via `gh pr view 51`.
    // Comment on PR #52 targeting dev -> ignored. Comment on PR #53 MERGED -> ignored.
    h.gh.fixtures.prViews.set(51, { state: "OPEN", baseRefName: "main" });
    h.gh.fixtures.prViews.set(52, { state: "OPEN", baseRefName: "dev" });
    h.gh.fixtures.prViews.set(53, { state: "MERGED", baseRefName: "main" });
    h.gh.fixtures.reviewComments = [
      reviewComment(501, 51, NEW),
      reviewComment(502, 51, NEWER),
      reviewComment(503, 52, NEW),
      reviewComment(504, 53, NEW),
    ];

    await h.runner.tick(NOW);
    expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([
      `github_pr:${REPO}#40:opened`,
      `github_pr:${REPO}:review_comment:501`,
      `github_pr:${REPO}:review_comment:502`,
    ]);
    // PR #51 metadata was cached per poll (only one `pr view 51` call for 2 comments).
    expect(
      h.gh.calls.filter((c) => c[0] === "pr" && c[1] === "view" && c[2] === "51"),
    ).toHaveLength(1);

    // If `pr view` fails for a new PR comment, fail the stream instead of dropping it.
    h.gh.fixtures.failing.add("pr view:54");
    h.gh.fixtures.issueComments = [issueComment(601, "pull/54", NEWER)];
    await h.runner.tick(NOW + 60_000);
    expect(h.store.get("pr")?.lastError).toContain("issue_comment");
  });

  it("discards stale poll results and cursor if subscription config changes mid-poll even with same updatedAt", async () => {
    const initial = record("pr", { source: "github_pr", repo: REPO, events: ["opened"] });
    const h = createHarness([initial]);
    h.gh.fixtures.prList = [pr(2, NEW)];
    h.gh.fixtures.onCall = () => {
      h.update("pr", {
        config: { source: "github_pr", repo: "acme/other", events: ["opened"] },
      });
    };

    await h.runner.tick(NOW);
    expect(h.triggers).toEqual([]);
    expect(h.store.get("pr")?.cursorStateJson).toBeNull();
  });

  it("continues processing poll results when only subscription name and updatedAt change mid-poll", async () => {
    const initial = record("pr", { source: "github_pr", repo: REPO, events: ["opened"] });
    const h = createHarness([initial]);
    h.gh.fixtures.prList = [pr(2, NEW)];
    h.gh.fixtures.onCall = () => {
      h.update("pr", {
        name: "Renamed PR watcher",
        updatedAt: CREATED_AT + 5_000,
      });
    };

    await h.runner.tick(NOW);
    expect(h.triggers).toHaveLength(1);
    expect(h.triggers[0]?.trigger.dedupeKey).toBe(`github_pr:${REPO}#2:opened`);
    expect(h.store.get("pr")?.cursorStateJson).not.toBeNull();
  });

  it("fails the stream without advancing cursor when comment pagination reaches MAX_COMMENT_PAGES before cursor boundary", async () => {
    const h = createHarness([
      record("pr", { source: "github_pr", repo: REPO, events: ["review_comment"] }),
    ]);
    // 20 * 50 + 1 = 1001 comments, all newer than CREATED_AT.
    h.gh.fixtures.reviewComments = Array.from({ length: 1001 }, (_, i) => {
      const id = 2001 - i;
      const ts = new Date(Date.parse(NEW) + id * 1_000).toISOString();
      return reviewComment(id, 2, ts);
    });

    await h.runner.tick(NOW);
    expect(h.triggers).toEqual([]);
    expect(h.store.get("pr")?.cursorStateJson).toBeNull();
    expect(h.store.get("pr")?.lastError).toContain("exceeded 20 pages");
  });

  it("succeeds when comment pagination reaches exact MAX_COMMENT_PAGES full pages with empty page 21", async () => {
    const h = createHarness([
      record("pr", { source: "github_pr", repo: REPO, events: ["review_comment"] }),
    ]);
    // Exactly 20 * 50 = 1000 comments, all newer than CREATED_AT; page 21 is [].
    h.gh.fixtures.reviewComments = Array.from({ length: 1000 }, (_, i) => {
      const id = 1000 - i;
      const ts = new Date(Date.parse(NEW) + id * 1_000).toISOString();
      return reviewComment(id, 2, ts);
    });

    await h.runner.tick(NOW);
    expect(h.triggers).toHaveLength(1000);
    expect(h.store.get("pr")?.cursorStateJson).not.toBeNull();
    expect(h.store.get("pr")?.lastError).toBeNull();
    expect(h.gh.calls.some((c) => c[0] === "api" && String(c[1]).includes("page=21"))).toBe(true);
  });

  it("fails the stream without advancing cursor if a comment is deleted between pages, and recovers on next poll", async () => {
    const h = createHarness([
      record("pr", { source: "github_pr", repo: REPO, events: ["review_comment"] }),
    ]);
    h.gh.fixtures.reviewComments = Array.from({ length: 100 }, (_, i) => {
      const id = 100 - i;
      const ts = new Date(Date.parse(NEW) + id * 1_000).toISOString();
      return reviewComment(id, 2, ts);
    });
    let deletedOnce = false;
    h.gh.fixtures.onCall = (args) => {
      const endpoint = String(args[1] ?? "");
      if (!deletedOnce && endpoint.includes("page=2")) {
        deletedOnce = true;
        // Delete comment 100 before page 2 is fetched so page 2 starts at 49 (skipping 50).
        h.gh.fixtures.reviewComments = h.gh.fixtures.reviewComments.slice(1);
      }
    };

    await h.runner.tick(NOW);
    expect(h.triggers).toEqual([]);
    expect(h.store.get("pr")?.cursorStateJson).toBeNull();
    expect(h.store.get("pr")?.lastError).toContain("shifted between pages");

    // Next poll with stable 99 comments emits all 99 including comment 50.
    delete h.gh.fixtures.onCall;
    await h.runner.tick(NOW + 60_000);
    expect(h.triggers).toHaveLength(99);
    expect(
      h.triggers.some((t) => t.trigger.dedupeKey === `github_pr:${REPO}:review_comment:50`),
    ).toBe(true);
    expect(h.store.get("pr")?.lastError).toBeNull();
  });

  it("does not write an old config poll error onto an updated subscription", async () => {
    const initial = record("pr", {
      source: "github_pr",
      repo: REPO,
      events: ["opened", "review_comment"],
    });
    const triggers: RecordedTrigger[] = [];
    const pollStates: RecordedPollState[] = [];
    const store = new Map<string, SubscriptionRecord>([[initial.id, initial]]);
    const gh = createGh();
    gh.fixtures.prList = [pr(2, NEW)];
    gh.fixtures.failing.add("reviewComments");

    const runner = new SubscriptionRunner({
      listSubscriptions: () => [...store.values()],
      getSubscription: (id) => store.get(id) ?? null,
      recordTrigger: async ({ subscription, trigger, cursorStateJson }) => {
        triggers.push({ subscriptionId: subscription.id, trigger, cursorStateJson });
        // Simulate UpdateSubscription changing repo & clearing lastError right after trigger commits.
        store.set(subscription.id, {
          ...subscription,
          config: { source: "github_pr", repo: "acme/new", events: ["opened", "review_comment"] },
          lastError: null,
          updatedAt: CREATED_AT + 10_000,
        });
      },
      recordPollState: async ({ subscription, lastError }) => {
        pollStates.push({ subscriptionId: subscription.id, lastError });
        const cur = store.get(subscription.id);
        if (cur) {
          store.set(subscription.id, { ...cur, lastError });
        }
      },
      isSafeMode: () => false,
      getDaemonPhase: () => "running",
      ghRunner: gh.runner,
      now: () => NOW,
    });

    await runner.tick(NOW);
    expect(triggers).toHaveLength(1);
    expect(pollStates).toEqual([]);
    expect(store.get("pr")?.lastError).toBeNull();
  });
});

describe("SubscriptionRunner github_ci", () => {
  function run(
    databaseId: number,
    workflowName: string,
    createdAt: string,
    headBranch = "feature",
  ) {
    return {
      databaseId,
      name: `${workflowName} run`,
      workflowName,
      headBranch,
      headSha: "deadbeef",
      conclusion: "failure",
      createdAt,
      updatedAt: createdAt,
      url: `https://github.com/${REPO}/actions/runs/${databaseId}`,
      event: "pull_request",
    };
  }

  it("resolves the PR head branch and filters workflow names and old runs", async () => {
    const h = createHarness([
      record("ci", { source: "github_ci", repo: REPO, prNumber: 7, workflowNames: ["CI"] }),
    ]);
    h.gh.fixtures.runList = [run(1, "CI", NEW), run(2, "Lint", NEW), run(3, "CI", OLD)];
    await h.runner.tick(NOW);
    expect(h.gh.calls[0]).toEqual(["pr", "view", "7", "--repo", REPO, "--json", "headRefName"]);
    const runListCall = h.gh.calls[1] ?? [];
    expect(runListCall.slice(0, 2)).toEqual(["run", "list"]);
    expect(runListCall).toEqual(
      expect.arrayContaining(["--status", "failure", "--branch", "feature", "--repo", REPO]),
    );
    expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([`github_ci:${REPO}:run:1`]);
    expect(h.triggers[0]?.trigger.trustLevel).toBe("untrusted");
    expect(h.triggers[0]?.trigger.body).toContain("deadbeef");

    await h.runner.tick(NOW + 60_000);
    expect(h.triggers).toHaveLength(1);
  });

  it("scopes to repo default branch when neither branch nor prNumber is specified, and passes --workflow per workflow", async () => {
    const h = createHarness([
      record("ci", { source: "github_ci", repo: REPO, workflowNames: ["CI"] }),
    ]);
    h.gh.fixtures.defaultBranch = "trunk";
    // 25 noisy Lint failures would crowd out the CI failure if `--workflow CI` were not passed.
    const noisyLintRuns = Array.from({ length: 25 }, (_, i) =>
      run(100 + i, "Lint", NEWER, "trunk"),
    );
    h.gh.fixtures.runList = [
      ...noisyLintRuns,
      run(50, "CI", NEW, "trunk"),
      run(51, "CI", NEW, "feature"),
    ];

    await h.runner.tick(NOW);
    expect(h.gh.calls[0]).toEqual(["repo", "view", REPO, "--json", "defaultBranchRef"]);
    expect(h.gh.calls[1]).toEqual(
      expect.arrayContaining(["--branch", "trunk", "--workflow", "CI"]),
    );
    expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([`github_ci:${REPO}:run:50`]);

    // If default branch cannot be resolved, fail the poll rather than watching all branches.
    const hFail = createHarness([record("ci-fail", { source: "github_ci", repo: REPO })]);
    hFail.gh.fixtures.failing.add("repo view");
    await hFail.runner.tick(NOW);
    expect(hFail.triggers).toEqual([]);
    expect(hFail.store.get("ci-fail")?.lastError).toContain("HTTP 502");
  });
});

const slackKeywordConfig: SubscriptionConfig = {
  source: "slack",
  channelId: "C1",
  mentionOnly: false,
  keywords: ["Deploy"],
};
const slackMentionConfig: SubscriptionConfig = {
  source: "slack",
  channelId: "C1",
  mentionOnly: true,
};
const SLACK_TS_1 = String(Date.parse(NEW) / 1000);
const SLACK_TS_2 = String(Date.parse(NEWER) / 1000);

function slackEvent(envelopeId: string, event: Record<string, unknown>) {
  return { type: "events_api", envelope_id: envelopeId, payload: { event } };
}

describe("SubscriptionRunner slack", () => {
  it("uses one connection, ACKs every envelope and filters channel/mention/keywords", async () => {
    const h = createHarness([
      record("kw", slackKeywordConfig),
      record("mention", slackMentionConfig),
    ]);
    await h.runner.tick(NOW);
    expect(h.slack.tokens).toEqual(["xapp-test"]);

    h.slack.push({ type: "hello" });
    h.slack.push(
      slackEvent("e1", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "please DEPLOY now",
        ts: SLACK_TS_1,
      }),
    );
    h.slack.push(
      slackEvent("e2", {
        type: "app_mention",
        channel: "C1",
        user: "U9",
        text: "<@U1> hello",
        ts: SLACK_TS_2,
      }),
    );
    h.slack.push(
      slackEvent("e3", { type: "message", channel: "C2", user: "U9", text: "deploy", ts: "1" }),
    );
    h.slack.push(
      slackEvent("e4", {
        type: "message",
        channel: "C1",
        bot_id: "B1",
        text: "deploy <@U1>",
        ts: SLACK_TS_2,
      }),
    );
    // Same message delivered again as a plain `message` event: deduped.
    h.slack.push(
      slackEvent("e5", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "<@U1> hello",
        ts: SLACK_TS_2,
      }),
    );
    await h.runner.tick(NOW);

    expect(h.slack.sent.map((s) => JSON.parse(s))).toEqual(
      ["e1", "e2", "e3", "e4", "e5"].map((envelope_id) => ({ envelope_id })),
    );
    expect(h.triggers.map((t) => [t.subscriptionId, t.trigger.dedupeKey])).toEqual([
      ["kw", `slack:C1:${SLACK_TS_1}`],
      ["mention", `slack:C1:${SLACK_TS_2}`],
    ]);
    expect(h.triggers.every((t) => t.trigger.trustLevel === "untrusted")).toBe(true);
    expect(h.triggers[0]?.trigger.body).toBe("please DEPLOY now");
    expect(h.slack.tokens).toHaveLength(1);
  });

  it("ACKs but drops events while draining or in safe mode", async () => {
    const h = createHarness([record("kw", slackKeywordConfig)]);
    await h.runner.tick(NOW);
    h.state.phase = "draining";
    h.slack.push(
      slackEvent("d1", {
        type: "message",
        channel: "C1",
        user: "U",
        text: "deploy",
        ts: SLACK_TS_1,
      }),
    );
    await h.runner.tick(NOW);
    h.state.phase = "running";
    h.state.safeMode = true;
    h.slack.push(
      slackEvent("s1", {
        type: "message",
        channel: "C1",
        user: "U",
        text: "deploy",
        ts: SLACK_TS_2,
      }),
    );
    await h.runner.tick(NOW);
    expect(h.slack.sent).toHaveLength(2);
    expect(h.triggers).toEqual([]);
    expect(h.slack.closed).toBe(1);
  });

  it("records a missing token without throwing", async () => {
    const h = createHarness([record("kw", slackKeywordConfig)], { env: {} });
    await h.runner.tick(NOW);
    await h.runner.tick(NOW + 15_000);
    expect(h.slack.tokens).toEqual([]);
    expect(h.store.get("kw")?.lastError).toBe(SLACK_TOKEN_MISSING_ERROR);
    expect(h.pollStates).toHaveLength(1);
    await expectRunnerError(h.runner.triggerPoll("kw"), "poll_failed");
  });

  it("reconnects after a disconnect envelope and closes when no slack subs remain", async () => {
    const h = createHarness([record("kw", slackKeywordConfig)]);
    await h.runner.tick(NOW);
    h.slack.push({ type: "disconnect", envelope_id: "x", reason: "refresh_requested" });
    await h.runner.tick(NOW);
    expect(h.slack.tokens).toHaveLength(2);
    expect(h.slack.closed).toBe(1);

    h.update("kw", { enabled: false });
    h.runner.refresh();
    expect(h.slack.closed).toBe(2);
    await h.runner.stop();
  });

  it("matches mentionOnly strictly against the bot's own user ID", async () => {
    const h = createHarness([record("mention", slackMentionConfig)]);
    h.slack.botUserId = "U_BOT";
    await h.runner.tick(NOW);

    // Mentioning a different user or prefix-similar user must NOT fire.
    h.slack.push(
      slackEvent("m1", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "hey <@U_OTHER> check this",
        ts: SLACK_TS_1,
      }),
    );
    h.slack.push(
      slackEvent("m2", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "hey <@U_BOT_2> check this",
        ts: String(Date.parse(NEW) / 1000 + 1),
      }),
    );
    // Mentioning the bot user itself in a `message` event DOES fire.
    const botTs = String(Date.parse(NEW) / 1000 + 2);
    h.slack.push(
      slackEvent("m3", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "hey <@U_BOT> please deploy",
        ts: botTs,
      }),
    );
    await h.runner.tick(NOW);

    expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([`slack:C1:${botTs}`]);
  });

  it("retries transiently failed Slack triggers per subscription without re-running succeeded ones", async () => {
    const h = createHarness([
      record("kw-ok", slackKeywordConfig),
      record("kw-flaky", slackKeywordConfig),
    ]);
    h.setFailRecordTrigger((subId) => subId === "kw-flaky");
    await h.runner.tick(NOW);

    h.slack.push(
      slackEvent("r1", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "deploy first",
        ts: SLACK_TS_1,
      }),
    );
    h.slack.push(
      slackEvent("r2", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "deploy second",
        ts: SLACK_TS_2,
      }),
    );
    await h.runner.tick(NOW);

    expect(h.triggers.map((t) => [t.subscriptionId, t.trigger.dedupeKey])).toEqual([
      ["kw-ok", `slack:C1:${SLACK_TS_1}`],
      ["kw-ok", `slack:C1:${SLACK_TS_2}`],
    ]);
    expect(h.store.get("kw-flaky")?.lastError).toContain("dispatch rejected");

    // Transient failure clears: next tick retries kw-flaky in order without re-firing kw-ok.
    h.setFailRecordTrigger(false);
    await h.runner.tick(NOW + 15_000);
    expect(h.triggers.map((t) => [t.subscriptionId, t.trigger.dedupeKey])).toEqual([
      ["kw-ok", `slack:C1:${SLACK_TS_1}`],
      ["kw-ok", `slack:C1:${SLACK_TS_2}`],
      ["kw-flaky", `slack:C1:${SLACK_TS_1}`],
      ["kw-flaky", `slack:C1:${SLACK_TS_2}`],
    ]);
    expect(h.store.get("kw-flaky")?.lastError).toBeNull();
  });

  it("does not leave a closed Slack socket registered if connection closes while resolving botUserId", async () => {
    vi.useFakeTimers();
    let resolveAuth!: (value: Response) => void;
    const authFetch = new Promise<Response>((resolve) => {
      resolveAuth = resolve;
    });
    const fetchSpy = vi.fn().mockReturnValue(authFetch);
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const h = createHarness([record("kw", slackKeywordConfig)], {
        env: {
          ANYPROJECTS_SLACK_APP_TOKEN: "xapp-test",
          ANYPROJECTS_SLACK_BOT_TOKEN: "xoxb-test",
        },
      });
      const tickPromise = h.runner.tick(NOW);
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      // Socket closes while auth.test is still awaiting.
      h.slack.closeRemote("dropped during setup");
      resolveAuth(new Response(JSON.stringify({ ok: true, user_id: "U_BOT" }), { status: 200 }));
      await tickPromise;

      // Reconnect timer fires and opens a new socket instead of thinking the closed one is active.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(h.slack.tokens).toHaveLength(2);
      await h.runner.stop();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("schedules reconnect immediately when setup closes after the initial reconnect timer already fired", async () => {
    vi.useFakeTimers();
    let resolveAuth!: (value: Response) => void;
    const authFetch = new Promise<Response>((resolve) => {
      resolveAuth = resolve;
    });
    const fetchSpy = vi.fn().mockReturnValue(authFetch);
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const h = createHarness([record("kw", slackKeywordConfig)], {
        env: {
          ANYPROJECTS_SLACK_APP_TOKEN: "xapp-test",
          ANYPROJECTS_SLACK_BOT_TOKEN: "xoxb-test",
        },
      });
      const tickPromise = h.runner.tick(NOW);
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      // Close during setup (schedules reconnect timer #1 for 1,000ms), then let timer #1 fire
      // BEFORE auth.test resolves so reconcileSlack sees the in-flight connection and does not connect yet.
      h.slack.closeRemote("dropped during setup");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.slack.tokens).toHaveLength(1);

      resolveAuth(new Response(JSON.stringify({ ok: true, user_id: "U_BOT" }), { status: 200 }));
      await tickPromise;

      // Without calling tick(), the closedDuringSetup branch must schedule timer #2 (2,000ms).
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.slack.tokens).toHaveLength(2);
      await h.runner.stop();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("discards queued Slack retry items when subscription config changes before retry flush", async () => {
    const h = createHarness([record("kw", slackKeywordConfig)]);
    h.setFailRecordTrigger(true);
    await h.runner.tick(NOW);

    h.slack.push(
      slackEvent("cfg-1", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "deploy staging",
        ts: SLACK_TS_1,
      }),
    );
    await h.runner.tick(NOW);
    expect(h.triggers).toEqual([]);

    // Edit the subscription config so the queued message would still match the new keywords;
    // the retry item must be discarded because it was accepted under the old config.
    h.update("kw", {
      config: { source: "slack", channelId: "C1", keywords: ["staging"], mentionOnly: false },
      updatedAt: CREATED_AT + 5_000,
    });
    h.setFailRecordTrigger(false);
    await h.runner.tick(NOW + 15_000);
    expect(h.triggers).toEqual([]);
  });

  it("calls auth.test at most once per connection even when auth.test fails, and still handles app_mention", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${address.port}`;
    const serverSockets = new Set<import("ws").WebSocket>();
    wss.on("connection", (ws) => {
      serverSockets.add(ws);
    });

    let authTestCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("apps.connections.open")) {
          return new Response(JSON.stringify({ ok: true, url: wsUrl }), { status: 200 });
        }
        authTestCalls += 1;
        return new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 200 });
      }),
    );

    const store = new Map<string, SubscriptionRecord>([
      ["mention", record("mention", slackMentionConfig)],
    ]);
    const triggers: RecordedTrigger[] = [];
    const env = {
      ANYPROJECTS_SLACK_APP_TOKEN: "xapp-test",
      ANYPROJECTS_SLACK_BOT_TOKEN: "xoxb-test",
    };
    const runner = new SubscriptionRunner({
      listSubscriptions: () => [...store.values()],
      getSubscription: (id) => store.get(id) ?? null,
      recordTrigger: async ({ subscription, trigger, cursorStateJson }) => {
        triggers.push({ subscriptionId: subscription.id, trigger, cursorStateJson });
      },
      recordPollState: async () => undefined,
      isSafeMode: () => false,
      getDaemonPhase: () => "running",
      env,
      now: () => NOW,
    });

    try {
      await runner.tick(NOW);
      expect(authTestCalls).toBe(1);

      const serverWs = [...serverSockets][0];
      expect(serverWs).toBeDefined();
      serverWs?.send(
        JSON.stringify({
          type: "events_api",
          envelope_id: "env-mention",
          payload: {
            event: {
              type: "app_mention",
              channel: "C1",
              user: "U9",
              text: "<@U_ANY_BOT> hello",
              ts: SLACK_TS_1,
            },
          },
        }),
      );
      await vi.waitFor(() => expect(triggers).toHaveLength(1));
      expect(triggers[0]?.trigger.dedupeKey).toBe(`slack:C1:${SLACK_TS_1}`);
      expect(authTestCalls).toBe(1);
    } finally {
      await runner.stop();
      for (const ws of serverSockets) {
        ws.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      vi.unstubAllGlobals();
    }
  });

  it("preserves mentionOnly retry items during Slack reconnect when botUserId resets to null", async () => {
    const h = createHarness([record("mention", slackMentionConfig)]);
    h.slack.botUserId = "U_BOT";
    h.setFailRecordTrigger(true);
    await h.runner.tick(NOW);

    const ts = String(Date.parse(NEW) / 1000 + 3);
    h.slack.push(
      slackEvent("mr1", {
        type: "message",
        channel: "C1",
        user: "U9",
        text: "hey <@U_BOT> deploy",
        ts,
      }),
    );
    await h.runner.tick(NOW);
    expect(h.triggers).toEqual([]);

    // Clear botUserId before reconnect begins so the reconnected socket has botUserId=null
    // and retry must fall back to the item's saved matchedBotUserId.
    h.slack.botUserId = null;
    h.slack.push({ type: "disconnect", envelope_id: "d-disc", reason: "refresh" });
    h.setFailRecordTrigger(false);
    await h.runner.tick(NOW + 15_000);
    expect(h.triggers.map((t) => [t.subscriptionId, t.trigger.dedupeKey])).toEqual([
      ["mention", `slack:C1:${ts}`],
    ]);
  });

  it("ignores non-bot user authorizations when inferring botUserId while still handling app_mention", async () => {
    const envWithBot = { ANYPROJECTS_SLACK_APP_TOKEN: "xapp-test" };
    const nonBotParsed = parseSlackEnvelope(
      JSON.stringify({
        type: "events_api",
        envelope_id: "e-nonbot",
        payload: {
          authorizations: [{ user_id: "U_HUMAN", is_bot: false }],
          event: {
            type: "app_mention",
            channel: "C1",
            user: "U9",
            text: "<@U_REAL_BOT> ping",
            ts: SLACK_TS_1,
          },
        },
      }),
    );
    expect(nonBotParsed?.botUserId).toBeNull();
    expect(nonBotParsed?.event?.type).toBe("app_mention");

    const h = createHarness([record("mention", slackMentionConfig)], { env: envWithBot });
    await h.runner.tick(NOW);
    h.slack.push({
      type: "events_api",
      envelope_id: "e1",
      payload: {
        authorizations: [{ user_id: "U_HUMAN", is_bot: false }],
        event: {
          type: "message",
          channel: "C1",
          user: "U9",
          text: "hello <@U_HUMAN>",
          ts: SLACK_TS_1,
        },
      },
    });
    h.slack.push({
      type: "events_api",
      envelope_id: "e2",
      payload: {
        authorizations: [
          { user_id: "U_HUMAN", is_bot: false },
          { user_id: "U_REAL_BOT", is_bot: true },
        ],
        event: {
          type: "app_mention",
          channel: "C1",
          user: "U9",
          text: "<@U_REAL_BOT> hi",
          ts: SLACK_TS_2,
        },
      },
    });
    const botMsgTs = String(Date.parse(NEWER) / 1000 + 1);
    h.slack.push({
      type: "events_api",
      envelope_id: "e3",
      payload: {
        event: {
          type: "message",
          channel: "C1",
          user: "U9",
          text: "<@U_REAL_BOT> follow up",
          ts: botMsgTs,
        },
      },
    });
    await h.runner.tick(NOW);
    expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([
      `slack:C1:${SLACK_TS_2}`,
      `slack:C1:${botMsgTs}`,
    ]);
  });

  it("prefers injected deps.env ANYPROJECTS_SLACK_BOT_USER_ID over socket botUserId and process.env", async () => {
    const prevEnvId = process.env.ANYPROJECTS_SLACK_BOT_USER_ID;
    process.env.ANYPROJECTS_SLACK_BOT_USER_ID = "U_PROCESS_ENV";
    try {
      const h = createHarness([record("mention", slackMentionConfig)], {
        env: {
          ANYPROJECTS_SLACK_APP_TOKEN: "xapp-test",
          ANYPROJECTS_SLACK_BOT_USER_ID: "U_INJECTED",
        },
      });
      h.slack.botUserId = "U_SOCKET";
      await h.runner.tick(NOW);

      const injectedTs = String(Date.parse(NEW) / 1000 + 5);
      h.slack.push(
        slackEvent("i1", {
          type: "message",
          channel: "C1",
          user: "U9",
          text: "hello <@U_SOCKET>",
          ts: SLACK_TS_1,
        }),
      );
      h.slack.push(
        slackEvent("i2", {
          type: "message",
          channel: "C1",
          user: "U9",
          text: "hello <@U_PROCESS_ENV>",
          ts: SLACK_TS_2,
        }),
      );
      h.slack.push(
        slackEvent("i3", {
          type: "message",
          channel: "C1",
          user: "U9",
          text: "hello <@U_INJECTED>",
          ts: injectedTs,
        }),
      );
      await h.runner.tick(NOW);
      expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([`slack:C1:${injectedTs}`]);

      // Verify createSlackConnector reads bot token/user id from the injected env rather than process.env.
      const prevEnvToken = process.env.ANYPROJECTS_SLACK_BOT_TOKEN;
      process.env.ANYPROJECTS_SLACK_BOT_TOKEN = "xoxb-process-env";
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
      const address = wss.address() as AddressInfo;
      const wsUrl = `ws://127.0.0.1:${address.port}`;
      const authTokensSeen: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("apps.connections.open")) {
            return new Response(JSON.stringify({ ok: true, url: wsUrl }), { status: 200 });
          }
          const headers = new Headers(init?.headers);
          authTokensSeen.push(headers.get("authorization") ?? "");
          return new Response(
            JSON.stringify({
              ok: true,
              user_id:
                headers.get("authorization") === "Bearer xoxb-injected-token"
                  ? "U_FROM_INJECTED_TOKEN"
                  : "U_FROM_PROCESS_TOKEN",
            }),
            { status: 200 },
          );
        }),
      );
      try {
        const socketById = await createSlackConnector({
          ANYPROJECTS_SLACK_BOT_USER_ID: "U_ONLY_ENV",
        }).connect("xapp-test", { onMessage: () => undefined, onClose: () => undefined });
        expect(socketById.botUserId).toBe("U_ONLY_ENV");
        expect(socketById.botUserIdResolved).toBe(true);
        socketById.close();

        const socketByToken = await createSlackConnector({
          ANYPROJECTS_SLACK_BOT_TOKEN: "xoxb-injected-token",
        }).connect("xapp-test", { onMessage: () => undefined, onClose: () => undefined });
        expect(authTokensSeen).toEqual(["Bearer xoxb-injected-token"]);
        expect(socketByToken.botUserId).toBe("U_FROM_INJECTED_TOKEN");
        expect(socketByToken.botUserIdResolved).toBe(true);
        socketByToken.close();
      } finally {
        vi.unstubAllGlobals();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        if (prevEnvToken === undefined) {
          delete process.env.ANYPROJECTS_SLACK_BOT_TOKEN;
        } else {
          process.env.ANYPROJECTS_SLACK_BOT_TOKEN = prevEnvToken;
        }
      }
    } finally {
      if (prevEnvId === undefined) {
        delete process.env.ANYPROJECTS_SLACK_BOT_USER_ID;
      } else {
        process.env.ANYPROJECTS_SLACK_BOT_USER_ID = prevEnvId;
      }
    }
  });

  it("records Slack retry queue overflow drops per subscription separately from lastError", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const h = createHarness([record("kw-overflow", slackKeywordConfig)]);
      h.setFailRecordTrigger(true);
      await h.runner.tick(NOW);

      const baseSec = Date.parse(NEW) / 1000;
      for (let i = 0; i < 205; i += 1) {
        h.slack.push(
          slackEvent(`ov-${i}`, {
            type: "message",
            channel: "C1",
            user: "U9",
            text: `deploy ${i}`,
            ts: String(baseSec + i),
          }),
        );
      }
      await h.runner.tick(NOW);
      expect(h.runner.getSlackRetryDropCounts()).toEqual({ "kw-overflow": 5 });
      expect(warnSpy).toHaveBeenCalledTimes(5);

      // Clearing failure recovers remaining 200 items and clears lastError, while drop count persists.
      h.setFailRecordTrigger(false);
      await h.runner.tick(NOW + 15_000);
      expect(h.triggers).toHaveLength(200);
      expect(h.store.get("kw-overflow")?.lastError).toBeNull();
      expect(h.runner.getSlackRetryDropCounts()).toEqual({ "kw-overflow": 5 });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("SubscriptionRunner cron", () => {
  const cronConfig: CronSubscriptionConfig = {
    source: "cron",
    schedule: "*/5 * * * *",
    prompt: "Summarize open PRs",
    timezone: "Asia/Tokyo",
  };

  it("runs off schedule without advancing the scheduled watermark", async () => {
    const cursorStateJson = '{"lastSlot":"2026-12-13T09:00"}';
    const h = createHarness([
      record(
        "cron",
        { ...cronConfig, schedule: "*/10 * * * *" },
        { cursorStateJson, lastError: "old" },
      ),
    ]);
    await expect(h.runner.triggerPoll("cron")).resolves.toEqual({ triggered: 1 });
    expect(h.triggers[0]).toMatchObject({
      cursorStateJson,
      trigger: {
        dedupeKey: `cron:cron:manual:${NOW}`,
        summary: 'Manual run "cron" (*/10 * * * *)',
        body: cronConfig.prompt,
        trustLevel: "trusted",
      },
    });
    expect(h.store.get("cron")).toMatchObject({ cursorStateJson, lastError: null });
    await h.runner.tick(NOW + 5 * 60_000);
    expect(h.triggers[1]?.trigger.dedupeKey).toBe("cron:cron:2026-12-13T09:10");
  });

  it("keeps manual and scheduled runs independent in the same minute", async () => {
    const h = createHarness([record("cron", cronConfig)]);
    await h.runner.triggerPoll("cron");
    expect(h.store.get("cron")?.cursorStateJson).toBeNull();
    await h.runner.tick(NOW);
    await h.runner.tick(NOW);
    expect(h.triggers).toHaveLength(2);
  });

  it("reports invalid timezones without firing a manual cron run", async () => {
    const h = createHarness([record("badzone", { ...cronConfig, timezone: "Nowhere/City" })]);
    await expectRunnerError(h.runner.triggerPoll("badzone"), "poll_failed");
    expect(h.store.get("badzone")?.lastError).toContain("invalid cron subscription");
    expect(h.triggers).toEqual([]);
  });

  it("rejects invalid, disabled, safe mode and draining manual runs", async () => {
    const h = createHarness([
      record("bad", { ...cronConfig, schedule: "61 * * * *" }),
      record("off", cronConfig, { enabled: false }),
      record("cron", cronConfig),
    ]);
    await expectRunnerError(h.runner.triggerPoll("bad"), "poll_failed");
    expect(h.store.get("bad")?.lastError).toContain("invalid cron subscription");
    await expectRunnerError(h.runner.triggerPoll("off"), "disabled");
    h.state.safeMode = true;
    await expectRunnerError(h.runner.triggerPoll("cron"), "safe_mode");
    h.state.safeMode = false;
    h.state.phase = "draining";
    await expectRunnerError(h.runner.triggerPoll("cron"), "daemon_draining");
    expect(h.triggers).toEqual([]);
  });

  it("fires once per matching slot without catch-up", async () => {
    const h = createHarness([record("cron", cronConfig)]);
    await h.runner.tick(NOW); // 09:05:10 JST
    await h.runner.tick(NOW + 30_000); // same slot
    await h.runner.tick(NOW + 50_000); // 09:06 -> no match
    expect(h.triggers).toHaveLength(1);
    expect(h.triggers[0]?.trigger).toEqual({
      subscriptionId: "cron",
      source: "cron",
      dedupeKey: "cron:cron:2026-12-13T09:05",
      summary: expect.stringContaining("*/5 * * * *"),
      body: "Summarize open PRs",
      trustLevel: "trusted",
    });
    expect(h.store.get("cron")?.cursorStateJson).toBe('{"lastSlot":"2026-12-13T09:05"}');

    // 09:20 after a long pause: only the current slot fires, 09:10/09:15 are not replayed.
    await h.runner.tick(NOW + 15 * 60_000);
    expect(h.triggers.map((t) => t.trigger.dedupeKey)).toEqual([
      "cron:cron:2026-12-13T09:05",
      "cron:cron:2026-12-13T09:20",
    ]);
  });

  it("honours an explicit untrusted level and reports invalid schedules", async () => {
    const h = createHarness([
      record("untrusted", { ...cronConfig, trustLevel: "untrusted" }),
      record("broken", { ...cronConfig, schedule: "61 * * * *" }),
      record("badzone", { ...cronConfig, timezone: "Nowhere/City" }),
    ]);
    await h.runner.tick(NOW);
    expect(h.triggers.map((t) => [t.subscriptionId, t.trigger.trustLevel])).toEqual([
      ["untrusted", "untrusted"],
    ]);
    expect(h.store.get("broken")?.lastError).toContain("invalid cron subscription");
    expect(h.store.get("badzone")?.lastError).toContain("invalid cron subscription");
  });
});

describe("SubscriptionRunner gating", () => {
  function allSources() {
    return [
      record("pr", { source: "github_pr", repo: REPO, events: ["opened"] }),
      record("cron", { source: "cron", schedule: "* * * * *", prompt: "p" }),
      record("slack", slackKeywordConfig),
    ];
  }

  it("never polls, connects or fires in safe mode", async () => {
    const h = createHarness(allSources());
    h.gh.fixtures.prList = [pr(2, NEW)];
    h.state.safeMode = true;
    await h.runner.tick(NOW);
    expect(h.gh.calls).toEqual([]);
    expect(h.slack.tokens).toEqual([]);
    expect(h.triggers).toEqual([]);
    await expectRunnerError(h.runner.triggerPoll("pr"), "safe_mode");
  });

  it("never polls or fires while draining", async () => {
    const h = createHarness(allSources());
    h.gh.fixtures.prList = [pr(2, NEW)];
    h.state.phase = "draining";
    await h.runner.tick(NOW);
    expect(h.gh.calls).toEqual([]);
    expect(h.triggers).toEqual([]);
    await expectRunnerError(h.runner.triggerPoll("cron"), "daemon_draining");
    h.state.phase = "shutting_down";
    await h.runner.tick(NOW);
    expect(h.triggers).toEqual([]);
  });

  it("triggerPoll validates the subscription and polls on demand", async () => {
    const h = createHarness([
      ...allSources(),
      record("off", { source: "github_pr", repo: REPO, events: ["opened"] }, { enabled: false }),
    ]);
    await expectRunnerError(h.runner.triggerPoll("missing"), "not_found");
    await expectRunnerError(h.runner.triggerPoll("off"), "disabled");

    h.gh.fixtures.prList = [pr(2, NEW), pr(3, NEW)];
    await expect(h.runner.triggerPoll("pr")).resolves.toEqual({ triggered: 2 });
    await expect(h.runner.triggerPoll("pr")).resolves.toEqual({ triggered: 0 });

    h.gh.fixtures.failing.add("pr list");
    await expectRunnerError(h.runner.triggerPoll("pr"), "poll_failed");
    expect(h.store.get("pr")?.lastError).toContain("HTTP 502");
  });

  it("re-validates eligibility in triggerPoll after awaiting an in-flight poll", async () => {
    const h = createHarness([
      record("pr", { source: "github_pr", repo: REPO, events: ["opened"] }),
    ]);
    let resolveInFlight!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    h.gh.fixtures.onCall = async () => {
      await gate;
    };

    const tickPromise = h.runner.tick(NOW);
    const manualPromise = h.runner.triggerPoll("pr");
    h.state.safeMode = true;
    resolveInFlight();

    await tickPromise;
    await expectRunnerError(manualPromise, "safe_mode");
    expect(h.gh.calls).toHaveLength(1);
  });

  it("does not advance the cursor when recording a trigger fails", async () => {
    const h = createHarness(
      [record("pr", { source: "github_pr", repo: REPO, events: ["opened"] })],
      {
        failRecordTrigger: true,
      },
    );
    h.gh.fixtures.prList = [pr(2, NEW)];
    await expectRunnerError(h.runner.triggerPoll("pr"), "poll_failed");
    expect(h.store.get("pr")?.cursorStateJson).toBeNull();
    expect(h.store.get("pr")?.lastError).toContain("dispatch rejected");
  });

  it("stops cleanly and ignores ticks afterwards", async () => {
    const h = createHarness(allSources());
    h.runner.start();
    await h.runner.stop();
    const triggersAtStop = h.triggers.length;
    const callsAtStop = h.gh.calls.length;
    await h.runner.tick(NOW + 60_000);
    expect(h.triggers.length).toBe(triggersAtStop);
    expect(h.gh.calls.length).toBe(callsAtStop);
  });
});

it("変更なしの24時間は毎時スロットだけを更新する", async () => {
  let digest = "A";
  const h = createHarness(
    [
      record("idle", {
        source: "cron",
        schedule: "5 * * * *",
        timezone: "UTC",
        prompt: "check",
        onlyWhenChanged: true,
      }),
    ],
    { digest: () => digest },
  );
  await h.runner.tick(NOW);
  expect(h.triggers).toHaveLength(1);
  const initial = h.store.get("idle")?.cursorStateJson;
  for (let i = 1; i <= 24; i++) await h.runner.tick(NOW + i * 3600000);
  expect(h.triggers).toHaveLength(1);
  expect(h.store.get("idle")?.cursorStateJson).not.toBe(initial);
  digest = "B";
  await h.runner.tick(NOW + 25 * 3600000);
  expect(h.triggers).toHaveLength(2);
});
it("自分のコメントだけを除外し別コミットへのレビューも配信する", async () => {
  const h = createHarness(
    [record("pr", { source: "github_pr", repo: REPO, events: ["review_comment"] })],
    { viewerLogin: "me" },
  );
  h.gh.fixtures.reviewComments = [
    { ...reviewComment(1, 2, NEW), commit_id: "old" },
    { ...reviewComment(2, 2, NEWER), commit_id: "new" },
    { ...reviewComment(3, 2, NEWER), user: { login: "ME" } },
  ];
  await h.runner.tick(NOW);
  expect(h.triggers.map((t) => t.trigger.headOid)).toEqual([undefined, undefined]);
  h.gh.fixtures.reviewComments.push({
    ...reviewComment(4, 2, "2026-12-04T00:00:00Z"),
    commit_id: "old",
  });
  await h.runner.tick(NOW + 120000);
  expect(h.triggers).toHaveLength(3);
});
it("本人のPR作成とCI失敗を残し同一ブランチの古い失敗だけを捨てる", async () => {
  const h = createHarness(
    [
      record("pr", { source: "github_pr", repo: REPO, events: ["opened"] }),
      record("ci", { source: "github_ci", repo: REPO, branch: "main" }),
    ],
    { viewerLogin: "octocat" },
  );
  h.gh.fixtures.prList = [pr(7, NEW)];
  const run = (databaseId: number, headSha: string, createdAt: string) => ({
    databaseId,
    headSha,
    createdAt,
    updatedAt: createdAt,
    headBranch: "main",
    conclusion: "failure",
    actor: { login: "octocat" },
  });
  h.gh.fixtures.runList = [run(1, "old", NEW), run(2, "new", NEWER)];
  await h.runner.tick(NOW);
  expect(h.triggers.map((t) => t.trigger.dedupeKey).sort()).toEqual([
    `github_ci:${REPO}:run:2`,
    `github_pr:${REPO}#7:opened`,
  ]);
  expect(h.gh.calls.some((c) => c[0] === "api")).toBe(false);
});

it.each(["success", null])(
  "新 head の CI が %s の場合も旧 head の遅い失敗を除外する",
  async (conclusion) => {
    const h = createHarness([record("ci", { source: "github_ci", repo: REPO, branch: "main" })]);
    const run = { name: "CI", workflowName: "CI", headBranch: "main", updatedAt: NEWER };
    h.gh.fixtures.runList = [
      { ...run, databaseId: 2, headSha: "new", createdAt: NEWER, conclusion },
    ];
    await h.runner.tick(NOW);
    h.gh.fixtures.runList = [
      { ...run, databaseId: 1, headSha: "old", createdAt: NEW, conclusion: "failure" },
    ];
    await h.runner.tick(NOW + 120000);
    expect(h.triggers).toEqual([]);
  },
);
