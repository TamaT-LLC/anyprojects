import { describe, expect, it } from "vitest";
import {
  BoundedIdSet,
  buildNativeNotificationSpec,
  type NativeNotificationSpec,
  type NotificationHost,
  type NotificationNavigationTarget,
  NotificationRouter,
} from "./notifications.js";
import { makeEvent } from "./test-fixtures.js";

function createHost(supported = true) {
  const shown: { spec: NativeNotificationSpec; onClick: () => void }[] = [];
  const host: NotificationHost = {
    isSupported: () => supported,
    show: (spec, handlers) => {
      shown.push({ spec, onClick: handlers.onClick });
    },
  };
  return { host, shown };
}

describe("buildNativeNotificationSpec", () => {
  it("競合・失敗・提案は静かに表示し、採用と質問は音で知らせる", () => {
    for (const event of [
      makeEvent({ id: "test", kind: "worker_failed" }),
      makeEvent({
        id: "triage",
        kind: "decision_requested",
        decisionKind: "question",
        decisionReason: "untrusted_briefing",
        trustLevel: "untrusted",
      }),
      makeEvent({ id: "test", kind: "conflict_detected" }),
      makeEvent({ id: "test", kind: "decision_requested", decisionKind: "context_proposal" }),
      makeEvent({
        id: "test",
        kind: "decision_requested",
        decisionReason: "routing_recommendation",
      }),
    ]) {
      expect(buildNativeNotificationSpec(event)).toMatchObject({ silent: true, urgency: "low" });
    }
    for (const decisionKind of ["adopt", "question"] as const)
      expect(
        buildNativeNotificationSpec(
          makeEvent({ id: "test", kind: "decision_requested", decisionKind, riskLevel: "low" }),
        ).silent,
      ).toBe(false);
  });
  it("highlights untrusted approvals as critical", () => {
    const spec = buildNativeNotificationSpec(
      makeEvent({ id: "u1", kind: "untrusted_approval", title: "PR #12 asks to run tests" }),
    );
    expect(spec).toMatchObject({
      title: "Untrusted Approval Required",
      subtitle: "PR #12 asks to run tests",
      urgency: "critical",
      silent: false,
    });
  });

  it("keeps worker_finished quiet and uses the event title", () => {
    const spec = buildNativeNotificationSpec(
      makeEvent({ id: "w1", kind: "worker_finished", title: "Worker A finished" }),
    );
    expect(spec).toMatchObject({ title: "Worker A finished", urgency: "low", silent: true });
    expect(spec).not.toHaveProperty("subtitle");
  });

  it("maps every kind", () => {
    for (const kind of [
      "permission_requested",
      "worker_failed",
      "quota_failover",
      "reminder_triggered",
      "conflict_detected",
      "drain_ready",
      "decision_requested",
      "verification_ready",
    ] as const) {
      expect(buildNativeNotificationSpec(makeEvent({ id: kind, kind })).kind).toBe(kind);
    }
  });

  it("elevates critical or untrusted decision_requested notifications to critical urgency", () => {
    const criticalSpec = buildNativeNotificationSpec(
      makeEvent({
        id: "d-crit",
        kind: "decision_requested",
        riskLevel: "critical",
        title: "Unsandboxed verification requested",
      }),
    );
    expect(criticalSpec.urgency).toBe("critical");

    const normalSpec = buildNativeNotificationSpec(
      makeEvent({
        id: "d-low",
        kind: "decision_requested",
        riskLevel: "low",
        title: "Choose approach",
      }),
    );
    expect(normalSpec.urgency).toBe("normal");
  });
});

describe("BoundedIdSet", () => {
  it("evicts the oldest ids beyond capacity", () => {
    const set = new BoundedIdSet(2);
    expect(set.add("a")).toBe(true);
    expect(set.add("a")).toBe(false);
    set.add("b");
    set.add("c");
    expect(set.size).toBe(2);
    expect(set.has("a")).toBe(false);
    expect(set.has("c")).toBe(true);
    expect(() => new BoundedIdSet(0)).toThrow(RangeError);
  });
});

describe("NotificationRouter", () => {
  it("deduplicates by event id across push and poll", () => {
    const { host, shown } = createHost();
    const router = new NotificationRouter({ host, onNavigate: () => undefined });
    const event = makeEvent({ id: "e1" });
    expect(router.route(event)).toBe("shown");
    expect(router.route(event)).toBe("duplicate");
    expect(router.routeBatch([event, makeEvent({ id: "e2" })], "e2")).toEqual([
      "duplicate",
      "shown",
    ]);
    expect(shown.map((entry) => entry.spec.id)).toEqual(["e1", "e2"]);
    expect(router.lastEventId).toBe("e2");
  });

  it("forgets old ids once the bounded memory is full", () => {
    const { host } = createHost();
    const router = new NotificationRouter({ host, onNavigate: () => undefined, dedupCapacity: 2 });
    router.route(makeEvent({ id: "a" }));
    router.route(makeEvent({ id: "b" }));
    router.route(makeEvent({ id: "c" }));
    expect(router.route(makeEvent({ id: "a" }))).toBe("shown");
    expect(router.route(makeEvent({ id: "c" }))).toBe("duplicate");
  });

  it("routes clicks to the event's project and thread", () => {
    const { host, shown } = createHost();
    const targets: NotificationNavigationTarget[] = [];
    const router = new NotificationRouter({ host, onNavigate: (target) => targets.push(target) });
    router.route(
      makeEvent({ id: "x", kind: "untrusted_approval", projectId: "p9", threadId: "t9" }),
    );
    router.route({
      id: "d",
      kind: "drain_ready",
      projectId: null,
      title: "Ready to Install Update",
      body: "All turns finished",
      createdAt: 1_700_000_000_000,
    });
    for (const entry of shown) {
      entry.onClick();
    }
    expect(targets).toEqual([
      {
        hostId: "local",
        eventId: "x",
        kind: "untrusted_approval",
        projectId: "p9",
        threadId: "t9",
      },
      { hostId: "local", eventId: "d", kind: "drain_ready", projectId: null, threadId: null },
    ]);
  });

  it("honours per-kind opt-out and unsupported hosts without re-showing later", () => {
    const { host, shown } = createHost(false);
    const router = new NotificationRouter({
      host,
      onNavigate: () => undefined,
      isKindEnabled: (kind) => kind !== "worker_finished",
    });
    expect(router.route(makeEvent({ id: "f", kind: "worker_finished" }))).toBe("disabled");
    expect(router.route(makeEvent({ id: "p" }))).toBe("unsupported");
    expect(router.route(makeEvent({ id: "p" }))).toBe("duplicate");
    expect(shown).toHaveLength(0);
  });

  it("primes a backlog without showing it", () => {
    const { host, shown } = createHost();
    const router = new NotificationRouter({ host, onNavigate: () => undefined });
    router.prime([makeEvent({ id: "old1" }), makeEvent({ id: "old2" })], "old2");
    expect(router.lastEventId).toBe("old2");
    expect(router.route(makeEvent({ id: "old1" }))).toBe("duplicate");
    expect(router.route(makeEvent({ id: "new" }))).toBe("shown");
    expect(shown).toHaveLength(1);
  });
});
it("日本語の通知でも依頼の内容を保持する", () => {
  const event = makeEvent({ id: "ja", kind: "permission_requested", title: "git status" });
  expect(buildNativeNotificationSpec(event, "ja")).toMatchObject({
    title: "承認が必要です",
    subtitle: event.title,
    body: event.body,
  });
});

it("リモートの質問・承認・完了・失敗をホストごとに重複排除して local の cursor を保つ", () => {
  const { host, shown } = createHost();
  const targets: NotificationNavigationTarget[] = [];
  const router = new NotificationRouter({
    host,
    onNavigate: (target) => targets.push(target),
    locale: () => "ja",
    localHostLabel: () => "この Mac",
  });
  router.route(makeEvent({ id: "local-cursor" }));
  const payload = {
    hostId: "a",
    connectionGen: 1,
    eventId: "q",
    kind: "question",
    projectId: "p",
    threadId: "t",
    projectName: "One",
    threadTitle: "Worker",
  } as const;
  const options = { hostName: "Studio", showHost: true };
  expect(router.routeHostEvent(payload, options)).toBe("shown");
  expect(router.routeHostEvent({ ...payload, connectionGen: 2 }, options)).toBe("duplicate");
  expect(router.routeHostEvent({ ...payload, hostId: "b" }, options)).toBe("shown");
  router.forgetHost("a");
  expect(router.routeHostEvent(payload, options)).toBe("shown");
  for (const kind of ["approval", "completed", "failed"] as const)
    router.routeHostEvent({ ...payload, kind, untrusted: true, eventId: kind }, options);
  expect(shown[0]?.spec.subtitle).toContain("この Mac");
  expect(shown[1]?.spec).toMatchObject({
    id: "a:q",
    title: "質問への回答が必要です",
    subtitle: "Studio · One",
  });
  expect(shown.slice(-3).map((n) => n.spec.kind)).toEqual([
    "untrusted_approval",
    "worker_finished",
    "worker_failed",
  ]);
  shown[1]?.onClick();
  expect(targets[0]).toMatchObject({ hostId: "a", projectId: "p", threadId: "t" });
  expect(router.lastEventId).toBe("local-cursor");
});

it("同じホストとスレッドの連続質問は質問ごとに OS 通知を1件だけ表示する", () => {
  const { host, shown } = createHost();
  const router = new NotificationRouter({ host, onNavigate: () => undefined });
  const question = {
    hostId: "a",
    connectionGen: 1,
    kind: "question",
    projectId: "p",
    threadId: "same",
    projectName: "Project",
    threadTitle: "Thread",
  } as const;
  for (const eventId of ["question:q1", "question:q1", "question:q2"]) {
    router.routeHostEvent({ ...question, eventId }, { hostName: "Studio", showHost: true });
  }
  expect(shown.map((n) => n.spec.id)).toEqual(["a:question:q1", "a:question:q2"]);
  expect(router.lastEventId).toBeNull();
});
