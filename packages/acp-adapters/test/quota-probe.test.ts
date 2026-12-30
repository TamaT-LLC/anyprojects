import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyAcpError,
  extractAntigravityTierLabel,
  extractTurnUsageMeta,
  parseAcpQuotaPools,
  parseAgyUsageJson,
  parseGrokUsageJson,
  probeEngineQuota,
  QuotaExceededError,
} from "../src/index.js";

describe("ACP quota & usage parsing", () => {
  it("parses Claude ACP quota/status pools including model-specific weekly pools", () => {
    const pools = parseAcpQuotaPools({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          state: "available",
          meters: [
            {
              meterId: "five_hour",
              label: "5-hour limit",
              usedPercent: 12.5,
              window: "PT5H",
              resetsAt: "2026-12-18T02:10:00.000Z",
            },
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 38.9,
              window: "P7D",
              resetsAt: "2026-12-18T22:00:00.000Z",
            },
          ],
        },
        {
          poolId: "seven_day_fable",
          label: "Fable weekly",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 7.8,
              window: "P7D",
              resetsAt: "2026-12-18T22:00:00.000Z",
            },
          ],
        },
      ],
    });

    expect(pools).toHaveLength(2);
    expect(pools[0]?.modelHint).toBeNull();
    expect(pools[0]?.meters[0]?.usedPercent).toBe(12.5);
    expect(pools[0]?.meters[0]?.resetsAt).toBe(Date.parse("2026-12-18T02:10:00.000Z"));
    expect(pools[1]?.modelHint).toBe("fable");
    expect(pools[1]?.meters[0]?.usedPercent).toBe(7.8);
  });

  it("parses grok usage --json output into monthly plan and PAYG pools", () => {
    const parsed = parseGrokUsageJson(
      JSON.stringify({
        status: "ok",
        plan: "Ultra",
        period: "monthly",
        usedPercent: 0.9603,
        resetsAt: "2027-01-13T01:25:58Z",
        payAsYouGo: {
          mode: "limited",
          usedCents: 1250,
          limitCents: 10000,
        },
      }),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.planLabel).toBe("Ultra");
    expect(parsed?.pools).toHaveLength(2);
    expect(parsed?.pools[0]?.meters[0]?.usedPercent).toBe(1);
    expect(parsed?.pools[0]?.meters[0]?.window).toBe("P1M");
    expect(parsed?.pools[1]?.poolId).toBe("pay_as_you_go");
    expect(parsed?.pools[1]?.meters[0]?.used).toBe(12.5);
    expect(parsed?.pools[1]?.meters[0]?.limit).toBe(100);
    expect(parsed?.pools[1]?.meters[0]?.unit).toBe("USD");
  });

  it("extracts Antigravity tier label from session/new _meta", () => {
    const label = extractAntigravityTierLabel({
      _meta: {
        antigravity: {
          tier: { name: "Google AI Ultra", id: "g1-ultra-tier" },
        },
      },
    });
    expect(label).toBe("Google AI Ultra");
  });

  it("管理プロファイルでも --gemini-dir を渡さずに agy usage --json を実行する", async () => {
    const engine = "antigravity";
    const command = process.execPath;
    const usage = `
      if (process.argv.slice(1).join(" ") !== "usage --json") process.exit(1);
      const groups = [{name:"Gemini Models", buckets:[{window:"weekly", remaining_fraction:0.6}]}];
      console.log(JSON.stringify({command:{data:{groups}}}));
    `;
    const result = await probeEngineQuota(engine, {
      spec: {
        engine,
        command,
        args: ["-e", "process.exit(1)", "--", "acp", "--gemini-dir", "managed"],
      },
      cli: { engine, command, args: ["-e", usage, "--"] },
      shouldAbortFallback: () => true,
    });
    expect(result).toMatchObject({
      ok: true,
      quotaSource: "cli_usage",
      pools: [{ label: "Gemini Models", meters: [{ window: "P7D", usedPercent: 40 }] }],
    });
  });

  it("parses agy usage --json output into model group pools with remaining_fraction converted to usedPercent", () => {
    const parsed = parseAgyUsageJson(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
                buckets: [
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.4155375,
                    reset_time: "2026-12-21T03:31:24Z",
                  },
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0.9205619,
                    reset_time: "2026-12-18T07:29:39Z",
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                description: "Models within this group: Claude Opus 5.5",
                buckets: [
                  {
                    id: "3p-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0,
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.pools).toHaveLength(2);
    expect(parsed?.pools[0]?.poolId).toBe("gemini_models");
    expect(parsed?.pools[0]?.label).toBe("Gemini Models");
    expect(parsed?.pools[0]?.state).toBe("available");
    expect(parsed?.pools[0]?.modelHint).toBeNull();
    expect(parsed?.pools[0]?.meters[0]).toMatchObject({
      meterId: "gemini-weekly",
      label: "Weekly limit",
      usedPercent: 58.4,
      window: "P7D",
      resetsAt: Date.parse("2026-12-21T03:31:24Z"),
      status: "ok",
    });
    expect(parsed?.pools[0]?.meters[1]).toMatchObject({
      meterId: "gemini-5h",
      label: "5-hour limit",
      usedPercent: 7.9,
      window: "PT5H",
      resetsAt: Date.parse("2026-12-18T07:29:39Z"),
      status: "ok",
    });
    expect(parsed?.pools[1]?.poolId).toBe("claude_and_gpt_models");
    expect(parsed?.pools[1]?.state).toBe("exhausted");
    expect(parsed?.pools[1]?.meters[0]?.usedPercent).toBe(100);
    expect(parsed?.pools[1]?.meters[0]?.status).toBe("exceeded");
    expect(parseAgyUsageJson("not json")).toBeNull();
  });

  it("extracts per-model token usage from Claude _meta.quota.model_usage", () => {
    const rows = extractTurnUsageMeta({
      _meta: {
        quota: {
          model_usage: [
            {
              model: "claude-opus-5[1m]",
              token_count: {
                inputTokens: 1200,
                outputTokens: 350,
                cachedInputTokens: 4000,
                cachedWriteTokens: 500,
                totalTokens: 6050,
              },
            },
          ],
        },
      },
    });
    expect(rows).toEqual([
      {
        model: "claude-opus-5[1m]",
        inputTokens: 1200,
        outputTokens: 350,
        uncachedInputTokens: 1200,
        cachedTokens: 4500,
        totalTokens: 6050,
      },
    ]);
  });

  it("separates provider overload from quota exhaustion and extracts -32003 resetsAt", () => {
    const overloaded = classifyAcpError({
      engine: "claude",
      message: "overloaded_error: model is currently overloaded",
    });
    expect(overloaded).toBeInstanceOf(QuotaExceededError);
    expect((overloaded as QuotaExceededError).limitKind).toBe("overloaded");

    const burst = classifyAcpError({
      engine: "codex",
      rpcCode: 429,
      message: "Too many requests: rate limit exceeded",
    });
    expect(burst).toBeInstanceOf(QuotaExceededError);
    expect((burst as QuotaExceededError).limitKind).toBe("rate_limit");

    const quota = classifyAcpError({
      engine: "claude",
      rpcCode: -32003,
      message: "Quota exceeded",
      rpcData: {
        resetsAt: "2026-12-18T05:00:00.000Z",
      },
    });
    expect(quota).toBeInstanceOf(QuotaExceededError);
    expect((quota as QuotaExceededError).limitKind).toBe("quota");
    expect((quota as QuotaExceededError).providerResetsAt).toBe(
      Date.parse("2026-12-18T05:00:00.000Z"),
    );

    const gcpOverloaded = classifyAcpError({
      engine: "antigravity",
      message: "RESOURCE_EXHAUSTED",
      rpcData: { status: "RESOURCE_EXHAUSTED", details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }] },
    });
    expect(gcpOverloaded).toBeInstanceOf(QuotaExceededError);
    expect((gcpOverloaded as QuotaExceededError).limitKind).toBe("overloaded");

    const gcpRateLimit = classifyAcpError({
      engine: "antigravity",
      message: "RESOURCE_EXHAUSTED",
      rpcData: { status: "RESOURCE_EXHAUSTED", details: [{ reason: "RATE_LIMIT_EXCEEDED" }] },
    });
    expect(gcpRateLimit).toBeInstanceOf(QuotaExceededError);
    expect((gcpRateLimit as QuotaExceededError).limitKind).toBe("rate_limit");

    const gcpQuota = classifyAcpError({
      engine: "antigravity",
      message: "RESOURCE_EXHAUSTED",
    });
    expect(gcpQuota).toBeInstanceOf(QuotaExceededError);
    expect((gcpQuota as QuotaExceededError).limitKind).toBe("quota");
  });

  it.skipIf(process.platform === "win32")(
    "escalates agy usage --json to SIGKILL when it ignores SIGTERM on timeout",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "anyprojects-quota-probe-"));
      const pidFile = join(dir, "stub.pid");
      const sigFile = join(dir, "stub.sig");
      const stubPath = join(dir, "agy");
      writeFileSync(
        stubPath,
        [
          "#!/bin/sh",
          `trap 'printf SIGTERM > ${JSON.stringify(sigFile)}' TERM`,
          `printf '%s' "$$" > ${JSON.stringify(pidFile)}`,
          "while :; do sleep 0.05; done",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(stubPath, 0o755);

      const originalPath = process.env["PATH"] ?? "";
      process.env["PATH"] = `${dir}:${originalPath}`;
      try {
        const result = await probeEngineQuota("antigravity", {
          timeoutMs: 600,
          sigkillGraceMs: 150,
          spec: {
            engine: "antigravity",
            command: process.execPath,
            args: ["-e", "process.exit(1)"],
          },
        });
        expect(result.ok).toBe(false);
        expect(result.error).toContain("timed out after 600ms");

        const pid = Number(readFileSync(pidFile, "utf8").trim());
        expect(Number.isInteger(pid) && pid > 0).toBe(true);

        const isGone = (): boolean => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (err) {
            return (err as NodeJS.ErrnoException).code === "ESRCH";
          }
        };
        await expect.poll(isGone, { timeout: 3_000, interval: 20 }).toBe(true);
        expect(readFileSync(sigFile, "utf8").trim()).toBe("SIGTERM");
      } finally {
        process.env["PATH"] = originalPath;
        try {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 0) {
            process.kill(pid, "SIGKILL");
          }
        } catch {
          // Process already terminated.
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "still SIGKILLs a SIGTERM-ignoring grandchild after the agy wrapper leader exits on SIGTERM",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "anyprojects-quota-probe-pg-"));
      const childPidFile = join(dir, "grandchild.pid");
      const childSigFile = join(dir, "grandchild.sig");
      const wrapperPath = join(dir, "agy");
      const childScriptPath = join(dir, "grandchild.sh");
      writeFileSync(
        childScriptPath,
        [
          "#!/bin/sh",
          `trap 'printf SIGTERM > ${JSON.stringify(childSigFile)}' TERM`,
          `printf '%s' "$$" > ${JSON.stringify(childPidFile)}`,
          "while :; do sleep 0.05; done",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(childScriptPath, 0o755);
      const wrapperPidFile = join(dir, "wrapper.pid");
      writeFileSync(
        wrapperPath,
        [
          "#!/bin/sh",
          `printf '%s' "$$" > ${JSON.stringify(wrapperPidFile)}`,
          `/bin/sh ${JSON.stringify(childScriptPath)} >/dev/null 2>&1 &`,
          "trap 'exit 143' TERM",
          "while :; do sleep 0.05; done",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(wrapperPath, 0o755);

      const originalPath = process.env["PATH"] ?? "";
      process.env["PATH"] = `${dir}:${originalPath}`;
      try {
        const result = await probeEngineQuota("antigravity", {
          timeoutMs: 800,
          sigkillGraceMs: 200,
          spec: {
            engine: "antigravity",
            command: process.execPath,
            args: ["-e", "process.exit(1)"],
          },
        });
        expect(result.ok).toBe(false);
        expect(result.error).toContain("timed out after 800ms");

        const wrapperPid = Number(readFileSync(wrapperPidFile, "utf8").trim());
        const grandchildPid = Number(readFileSync(childPidFile, "utf8").trim());
        expect(Number.isInteger(wrapperPid) && wrapperPid > 0).toBe(true);
        expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
        expect(grandchildPid).not.toBe(wrapperPid);

        const isGone = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (err) {
            return (err as NodeJS.ErrnoException).code === "ESRCH";
          }
        };
        await expect.poll(() => isGone(wrapperPid), { timeout: 3_000, interval: 20 }).toBe(true);
        await expect.poll(() => isGone(grandchildPid), { timeout: 3_000, interval: 20 }).toBe(true);
        expect(readFileSync(childSigFile, "utf8").trim()).toBe("SIGTERM");
      } finally {
        process.env["PATH"] = originalPath;
        for (const file of [wrapperPidFile, childPidFile]) {
          try {
            const pid = Number(readFileSync(file, "utf8").trim());
            if (Number.isInteger(pid) && pid > 0) {
              process.kill(pid, "SIGKILL");
            }
          } catch {
            // Process already terminated.
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "resolves agy usage --json promptly and reaps orphan MCP grandchildren holding stdout open",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "anyprojects-quota-probe-holdfd-"));
      const childPidFile = join(dir, "mcp-grandchild.pid");
      const fallbackMarker = join(dir, "fallback-called");
      const agyPath = join(dir, "agy");

      const sampleUsageJson = JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0.75,
                  },
                ],
              },
            ],
          },
        },
      });

      writeFileSync(
        agyPath,
        [
          "#!/bin/sh",
          // Keep stdout/stderr inherited on background child and synchronously record $! before exit 0.
          "sleep 30 &",
          `printf '%s' "$!" > ${JSON.stringify(childPidFile)}`,
          `printf '%s\\n' '${sampleUsageJson}'`,
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(agyPath, 0o755);

      const originalPath = process.env["PATH"] ?? "";
      process.env["PATH"] = `${dir}:${originalPath}`;
      const startedAt = Date.now();
      try {
        const result = await probeEngineQuota("antigravity", {
          timeoutMs: 5_000,
          sigkillGraceMs: 200,
          spec: {
            engine: "antigravity",
            command: process.execPath,
            args: [
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(fallbackMarker)}, "1"); process.exit(1);`,
            ],
          },
        });
        const elapsedMs = Date.now() - startedAt;
        expect(result.ok).toBe(true);
        expect(result.quotaSource).toBe("cli_usage");
        expect(result.pools).toHaveLength(1);
        expect(result.pools[0]?.meters[0]?.usedPercent).toBe(25);
        expect(elapsedMs).toBeLessThan(3_000);
        expect(() => readFileSync(fallbackMarker, "utf8")).toThrow();

        await expect
          .poll(
            () => {
              try {
                const pid = Number(readFileSync(childPidFile, "utf8").trim());
                if (!Number.isInteger(pid) || pid <= 0) return false;
                process.kill(pid, 0);
                return false;
              } catch (err) {
                return (err as NodeJS.ErrnoException).code === "ESRCH";
              }
            },
            { timeout: 3_000, interval: 20 },
          )
          .toBe(true);
      } finally {
        process.env["PATH"] = originalPath;
        try {
          const pid = Number(readFileSync(childPidFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 0) {
            process.kill(pid, "SIGKILL");
          }
        } catch {
          // Already reaped.
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "passes --include-default-customizations=false on antigravity ACP fallback probe and reaps worker grandchildren",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "anyprojects-quota-probe-acpfb-"));
      const argsFile = join(dir, "acp-args.json");
      const workerPidFile = join(dir, "acp-worker.pid");
      const agyStubJs = join(dir, "agy-stub.js");
      const agyPath = join(dir, "agy");

      writeFileSync(
        agyStubJs,
        [
          'const { spawn } = require("node:child_process");',
          'const fs = require("node:fs");',
          'const readline = require("node:readline");',
          "const argv = process.argv.slice(2);",
          'if (argv[0] === "usage") { process.exit(1); }',
          `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(argv));`,
          'const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          `fs.writeFileSync(${JSON.stringify(workerPidFile)}, String(worker.pid));`,
          "const rl = readline.createInterface({ input: process.stdin });",
          'rl.on("line", (line) => {',
          "  const msg = JSON.parse(line);",
          "  if (msg.id === 1) {",
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");',
          "  } else if (msg.id === 3) {",
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { sessionId: "s1", _meta: { antigravity: { tier: { name: "Google AI Ultra" } } } } }) + "\\n");',
          "  }",
          "});",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        agyPath,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(agyStubJs)} "$@"\n`,
        "utf8",
      );
      chmodSync(agyPath, 0o755);

      const originalPath = process.env["PATH"] ?? "";
      process.env["PATH"] = `${dir}:${originalPath}`;
      try {
        const result = await probeEngineQuota("antigravity", {
          timeoutMs: 4_000,
          sigkillGraceMs: 200,
        });
        expect(result.ok).toBe(true);
        expect(result.quotaSource).toBe("tier_only");
        expect(result.planLabel).toBe("Google AI Ultra");
        const recordedArgs = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
        expect(recordedArgs).toContain("--include-default-customizations=false");

        const workerPid = Number(readFileSync(workerPidFile, "utf8").trim());
        expect(Number.isInteger(workerPid) && workerPid > 0).toBe(true);
        await expect
          .poll(
            () => {
              try {
                process.kill(workerPid, 0);
                return false;
              } catch (err) {
                return (err as NodeJS.ErrnoException).code === "ESRCH";
              }
            },
            { timeout: 3_000, interval: 20 },
          )
          .toBe(true);
      } finally {
        process.env["PATH"] = originalPath;
        try {
          const workerPid = Number(readFileSync(workerPidFile, "utf8").trim());
          if (Number.isInteger(workerPid) && workerPid > 0) {
            process.kill(workerPid, "SIGKILL");
          }
        } catch {
          // Already reaped.
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
