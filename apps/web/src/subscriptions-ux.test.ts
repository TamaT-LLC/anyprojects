import type { GithubPrSubscriptionConfig } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  buildSubscriptionConfigFromDraft,
  describeCronSchedule,
  inferGithubRepoSlugs,
  STARTER_RECIPES,
  summarizeSubscriptionConfig,
} from "./components/SubscriptionsPanel.js";
import { getPrWatchStatus } from "./components/subscription-meta.js";

function repository(rootPath: string, isPrimary = false) {
  return { id: rootPath, projectId: "project", rootPath, isPrimary, defaultBaseBranch: "main" };
}

describe("Connected GitHub repositories", () => {
  it("orders the primary first and deduplicates aliases without mutating the input", () => {
    const repos = [
      repository("/src/github.com/team/a.b.git"),
      repository("git@github.com:Org/primary-repo.git", true),
      repository("/src/GITHUB.COM/org/primary-repo/"),
      repository("/src/github.com/team/a.b/packages/api"),
    ];
    expect(inferGithubRepoSlugs(repos)).toEqual(["Org/primary-repo", "team/a.b"]);
    expect(repos[0]?.isPrimary).toBe(false);
  });
  it("does not guess missing or invalid slugs", () => {
    expect(inferGithubRepoSlugs(undefined)).toEqual([]);
    expect(
      inferGithubRepoSlugs(
        [
          "/local/project",
          "/notgithub.com/a/b",
          "/github.com/a/",
          "/github.com/a/b c",
          "/github.com/a/..",
        ].map((path) => repository(path)),
      ),
    ).toEqual([]);
  });
});

describe("Starter recipes", () => {
  it("creates PR and default-branch CI configs with a connected repo", () => {
    const [pr, ci] = STARTER_RECIPES;
    expect(buildSubscriptionConfigFromDraft({ ...pr.draft, repo: "org/app" })).toEqual({
      ok: true,
      name: "PR Review Watch",
      config: { source: "github_pr", repo: "org/app", events: ["opened", "review_comment"] },
    });
    expect(buildSubscriptionConfigFromDraft({ ...ci.draft, repo: "org/app" })).toEqual({
      ok: true,
      name: "CI Failure Watch",
      config: { source: "github_ci", repo: "org/app" },
    });
    expect(buildSubscriptionConfigFromDraft(pr.draft).ok).toBe(false);
  });
  it("creates ready-to-run cron prompts without a repository", () => {
    const [, , daily, hourly] = STARTER_RECIPES;
    expect(buildSubscriptionConfigFromDraft(daily.draft)).toMatchObject({
      ok: true,
      name: "Weekday Morning Digest",
      config: { schedule: "0 9 * * 1-5", prompt: expect.stringContaining("Shared Context") },
    });
    expect(buildSubscriptionConfigFromDraft(hourly.draft)).toMatchObject({
      ok: true,
      name: "Hourly Status Check",
      config: { schedule: "0 * * * *", prompt: expect.stringContaining("active Workers") },
    });
  });
});

it.each([
  ["0 * * * *", "Every hour at :00"],
  ["0 9 * * *", "Every day at 09:00 local time"],
  [" 0  9 * * 1-5 ", "Weekdays (Mon–Fri) at 09:00 local time"],
  ["0 18 * * 1-5", "Weekdays (Mon–Fri) at 18:00 local time"],
  ["0 9 * * 1", "Every Monday at 09:00 local time"],
  ["*/5 * * * *", "Custom 5-field schedule (local time)"],
  ["0 * * * 1", "Custom 5-field schedule (local time)"],
])("describes %s", (schedule, description) =>
  expect(describeCronSchedule(schedule)).toBe(description),
);

describe("One-shot PR watch", () => {
  const config: GithubPrSubscriptionConfig = {
    source: "github_pr",
    repo: "org/app",
    events: [],
    oneShot: { prNumber: 7, expiresAt: 100, watchStateChange: false },
  };
  it("summarizes the PR and the watched signals", () => {
    expect(summarizeSubscriptionConfig(config)).toBe(
      "org/app#7 · Checks finished, New reviews or comments",
    );
  });
  it.each([
    [true, null, undefined, "watching"],
    [false, 99, "checks_settled", "completed"],
    // The final poll can pass the deadline and still find a result.
    [false, 100, "checks_settled", "completed"],
    [false, 100, "activity_increased", "completed"],
    [false, 100, "state_changed", "completed"],
    [false, 100, "expired", "expired"],
    [false, null, undefined, "stopped"],
  ] as const)(
    "enabled=%s, last triggered at %s with reason %s is %s",
    (enabled, lastTriggeredAt, firedReason, status) => {
      const cursorStateJson = JSON.stringify({ runId: "run", firedReason });
      expect(getPrWatchStatus({ config, enabled, lastTriggeredAt, cursorStateJson })).toBe(status);
    },
  );
  it("does not label recurring subscriptions", () => {
    const { oneShot: _, ...recurring } = config;
    expect(
      getPrWatchStatus({
        config: recurring,
        enabled: true,
        lastTriggeredAt: null,
        cursorStateJson: null,
      }),
    ).toBeNull();
  });
});
