import { describe, expect, it } from "vitest";
import type { CommandRunner, CommandRunnerResult } from "../src/git/pr.js";
import { COMPANION_TAILSCALE_HTTPS_PORT, TailscaleService } from "../src/remote/tailscale.js";

type Handler = (args: readonly string[]) => CommandRunnerResult;

function ok(stdout: string): CommandRunnerResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function fail(stderr: string, exitCode = 1): CommandRunnerResult {
  return { stdout: "", stderr, exitCode };
}

function createRunner(handler: Handler) {
  const calls: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
  const runner: CommandRunner = async (file, args, options) => {
    calls.push({ file, args, env: options.env });
    return handler(args);
  };
  return { runner, calls };
}

const RUNNING_STATUS = JSON.stringify({
  BackendState: "Running",
  TailscaleIPs: ["100.64.0.9"],
  Self: { DNSName: "mac.tail1234.ts.net.", TailscaleIPs: ["100.64.0.1", "fd7a::1"] },
});

const ACTIVE_SERVE = JSON.stringify({
  TCP: { "443": { HTTPS: true } },
  Web: { "mac.tail1234.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:4317" } } } },
});

function argsKey(args: readonly string[]): string {
  return args.join(" ");
}

describe("TailscaleService.getStatus", () => {
  it("parses a running node with an active serve config", async () => {
    const { runner, calls } = createRunner((args) => {
      switch (argsKey(args)) {
        case "status --json":
          return ok(RUNNING_STATUS);
        case "serve status --json":
          return ok(`warning: noise\n${ACTIVE_SERVE}`);
        default:
          return fail("unexpected");
      }
    });
    const status = await new TailscaleService({ runner }).getStatus();
    expect(status).toEqual({
      installed: true,
      running: true,
      dnsName: "mac.tail1234.ts.net",
      tailnetIp: "100.64.0.1",
      serveUrl: "https://mac.tail1234.ts.net",
      serveActive: true,
    });
    expect(calls[0]?.file).toBe("tailscale");
    expect(calls[0]?.env).toBe(process.env);
  });

  it("reports serve inactive for an empty serve config", async () => {
    const { runner } = createRunner((args) =>
      argsKey(args) === "status --json" ? ok(RUNNING_STATUS) : ok("{}"),
    );
    const status = await new TailscaleService({ runner, binary: "/opt/ts" }).getStatus();
    expect(status.running).toBe(true);
    expect(status.serveActive).toBe(false);
    expect(status.serveUrl).toBeNull();
  });

  it("falls back to top-level TailscaleIPs", async () => {
    const { runner } = createRunner((args) =>
      argsKey(args) === "status --json"
        ? ok(JSON.stringify({ BackendState: "Running", TailscaleIPs: ["100.1.2.3"], Self: {} }))
        : ok("{}"),
    );
    const status = await new TailscaleService({ runner }).getStatus();
    expect(status.tailnetIp).toBe("100.1.2.3");
    expect(status.dnsName).toBeNull();
  });

  it("reports a stopped backend as installed but not running", async () => {
    const { runner, calls } = createRunner(() => ({
      stdout: JSON.stringify({ BackendState: "Stopped", Self: { DNSName: "" } }),
      stderr: "Tailscale is stopped.",
      exitCode: 1,
    }));
    const status = await new TailscaleService({ runner }).getStatus();
    expect(status.installed).toBe(true);
    expect(status.running).toBe(false);
    expect(status.serveActive).toBe(false);
    expect(status.error).toBe("Tailscale is stopped.");
    expect(calls).toHaveLength(1);
  });

  it.each([
    {
      label: "ENOENT",
      result: { stdout: "", stderr: "spawn tailscale ENOENT", exitCode: -1, executionError: true },
    },
    { label: "exit 127", result: fail("command not found", 127) },
  ])("reports a missing binary ($label) without throwing", async ({ result }) => {
    const { runner } = createRunner(() => result);
    const status = await new TailscaleService({ runner }).getStatus();
    expect(status).toMatchObject({
      installed: false,
      running: false,
      dnsName: null,
      tailnetIp: null,
      serveUrl: null,
      serveActive: false,
    });
    expect(status.error).toBeTruthy();
  });

  it("never throws when the runner rejects", async () => {
    const runner: CommandRunner = async () => {
      throw new Error("boom");
    };
    const status = await new TailscaleService({ runner }).getStatus();
    expect(status.installed).toBe(false);
    expect(status.error).toBe("boom");
  });

  it("uses the real default runner against a missing binary", async () => {
    const status = await new TailscaleService({
      binary: "/nonexistent/anyprojects-tailscale-missing",
    }).getStatus();
    expect(status.installed).toBe(false);
    expect(status.error).toBeTruthy();
  });
});

describe("TailscaleService.configureServe", () => {
  it("enables serve against the loopback port", async () => {
    let serveOn = false;
    const { runner, calls } = createRunner((args) => {
      const key = argsKey(args);
      if (key === "serve --bg http://127.0.0.1:4317") {
        serveOn = true;
        return ok("");
      }
      if (key === "status --json") {
        return ok(RUNNING_STATUS);
      }
      if (key === "serve status --json") {
        return ok(serveOn ? ACTIVE_SERVE : "{}");
      }
      return fail("unexpected");
    });
    const status = await new TailscaleService({ runner }).configureServe(true, 4317);
    expect(calls[0]?.args).toEqual(["serve", "--bg", "http://127.0.0.1:4317"]);
    expect(status.serveActive).toBe(true);
    expect(status.serveUrl).toBe("https://mac.tail1234.ts.net");
    expect(status.error).toBeUndefined();
  });

  it("disables serve with --https=443 off", async () => {
    const { runner, calls } = createRunner((args) =>
      argsKey(args) === "status --json" ? ok(RUNNING_STATUS) : ok(""),
    );
    const status = await new TailscaleService({ runner }).configureServe(false, 4317);
    expect(calls[0]?.args).toEqual(["serve", "--https=443", "off"]);
    expect(calls.map((call) => argsKey(call.args))).not.toContain("serve reset");
    expect(status.serveActive).toBe(false);
  });

  it("surfaces off failures without calling serve reset", async () => {
    const { runner, calls } = createRunner((args) => {
      const key = argsKey(args);
      if (key === "serve --https=443 off") {
        return fail("handler does not exist");
      }
      return key === "status --json" ? ok(RUNNING_STATUS) : ok("{}");
    });
    const status = await new TailscaleService({ runner }).configureServe(false, 4317);
    expect(calls.map((call) => argsKey(call.args))).not.toContain("serve reset");
    expect(calls[0]?.args).toEqual(["serve", "--https=443", "off"]);
    expect(status.error).toBe("handler does not exist");
  });

  it("surfaces enable failures in the returned status", async () => {
    const { runner } = createRunner((args) => {
      const key = argsKey(args);
      if (key.startsWith("serve --bg")) {
        return fail("serve is not enabled on your tailnet");
      }
      return key === "status --json" ? ok(RUNNING_STATUS) : ok("{}");
    });
    const status = await new TailscaleService({ runner }).configureServe(true, 4317);
    expect(status.serveActive).toBe(false);
    expect(status.error).toBe("serve is not enabled on your tailnet");
  });

  it("rejects invalid ports without running serve", async () => {
    const { runner, calls } = createRunner((args) =>
      argsKey(args) === "status --json" ? ok(RUNNING_STATUS) : ok("{}"),
    );
    const status = await new TailscaleService({ runner }).configureServe(true, 0);
    expect(status.error).toMatch(/invalid port/);
    expect(calls.some((call) => call.args.includes("--bg"))).toBe(false);
  });

  it("reports missing binary on configure without throwing", async () => {
    const { runner } = createRunner(() => fail("not found", 127));
    const status = await new TailscaleService({ runner }).configureServe(false, 4317);
    expect(status.installed).toBe(false);
    expect(status.error).toBeTruthy();
  });

  it("configures companion HTTPS port 8443 without disturbing browser serve on 443", async () => {
    const activePorts = new Set<number>([443]);
    const { runner, calls } = createRunner((args) => {
      const key = argsKey(args);
      if (key === `serve --bg --https=${COMPANION_TAILSCALE_HTTPS_PORT} http://127.0.0.1:43122`) {
        activePorts.add(COMPANION_TAILSCALE_HTTPS_PORT);
        return ok("");
      }
      if (key === `serve --https=${COMPANION_TAILSCALE_HTTPS_PORT} off`) {
        activePorts.delete(COMPANION_TAILSCALE_HTTPS_PORT);
        return ok("");
      }
      if (key === "status --json") {
        return ok(RUNNING_STATUS);
      }
      if (key === "serve status --json") {
        const tcp: Record<string, { HTTPS: boolean }> = {};
        const web: Record<string, { Handlers: Record<string, { Proxy: string }> }> = {};
        if (activePorts.has(443)) {
          tcp["443"] = { HTTPS: true };
          web["mac.tail1234.ts.net:443"] = {
            Handlers: { "/": { Proxy: "http://127.0.0.1:4317" } },
          };
        }
        if (activePorts.has(COMPANION_TAILSCALE_HTTPS_PORT)) {
          tcp[String(COMPANION_TAILSCALE_HTTPS_PORT)] = { HTTPS: true };
          web[`mac.tail1234.ts.net:${COMPANION_TAILSCALE_HTTPS_PORT}`] = {
            Handlers: { "/": { Proxy: "http://127.0.0.1:43122" } },
          };
        }
        return ok(JSON.stringify({ TCP: tcp, Web: web }));
      }
      return fail(`unexpected: ${key}`);
    });

    const svc = new TailscaleService({ runner });
    const enabled = await svc.configureServeForPort(true, 43_122, COMPANION_TAILSCALE_HTTPS_PORT);
    expect(enabled.portActive).toBe(true);
    expect(enabled.status.serveActive).toBe(true);
    expect(enabled.error).toBeUndefined();
    expect(
      await svc.isServeProxyingTo(COMPANION_TAILSCALE_HTTPS_PORT, ["http://127.0.0.1:43122"]),
    ).toBe(true);
    expect(
      await svc.isServeProxyingTo(COMPANION_TAILSCALE_HTTPS_PORT, ["http://127.0.0.1:3000"]),
    ).toBe(false);

    const disabled = await svc.configureServeForPort(false, 0, COMPANION_TAILSCALE_HTTPS_PORT);
    expect(disabled.portActive).toBe(false);
    expect(disabled.status.serveActive).toBe(true);
    expect(activePorts.has(443)).toBe(true);
    expect(calls.some((c) => argsKey(c.args) === "serve --https=443 off")).toBe(false);
    expect(await svc.isServePortActive(COMPANION_TAILSCALE_HTTPS_PORT)).toBe(false);

    // Single serve status --json probe parses both port 443 and port 8443 without duplicate spawns;
    // if serve status --json rejects during configureServeForPort, return structured error.
    let probeCalls = 0;
    const svcWithRejectingProbe = new TailscaleService({
      runner: async (_bin, args) => {
        const key = argsKey(args);
        if (key === "serve status --json") {
          probeCalls += 1;
          throw new Error("serve status RPC timeout");
        }
        if (key === "status --json") {
          return ok(RUNNING_STATUS);
        }
        return ok("");
      },
    });
    const probeErr = await svcWithRejectingProbe.configureServeForPort(
      true,
      43_122,
      COMPANION_TAILSCALE_HTTPS_PORT,
    );
    expect(probeCalls).toBe(1);
    expect(probeErr.portActive).toBe(false);
    expect(probeErr.error).toContain("serve status RPC timeout");

    // Non-zero exit code on serve status --json probe also surfaces error in a single subprocess call
    let nzCalls = 0;
    const svcWithNonZeroProbe = new TailscaleService({
      runner: async (_bin, args) => {
        const key = argsKey(args);
        if (key === "serve status --json") {
          nzCalls += 1;
          return fail("serve status exited non-zero");
        }
        if (key === "status --json") {
          return ok(RUNNING_STATUS);
        }
        return ok("");
      },
    });
    const nzErr = await svcWithNonZeroProbe.configureServeForPort(
      true,
      43_122,
      COMPANION_TAILSCALE_HTTPS_PORT,
    );
    expect(nzCalls).toBe(1);
    expect(nzErr.portActive).toBe(false);
    expect(nzErr.error).toContain("serve status exited non-zero");

    // Port 443 serve probe non-zero exit also surfaces on getStatus().error
    const svcWith443StatusErr = new TailscaleService({
      runner: async (_bin, args) => {
        switch (argsKey(args)) {
          case "status --json":
            return ok(RUNNING_STATUS);
          case "serve status --json":
            return fail("tailscaled serve status unavailable");
          default:
            return fail("unexpected");
        }
      },
    });
    const statusWith443Err = await svcWith443StatusErr.getStatus();
    expect(statusWith443Err.running).toBe(true);
    expect(statusWith443Err.serveActive).toBe(false);
    expect(statusWith443Err.error).toContain("tailscaled serve status unavailable");

    // Empty or malformed JSON from `serve status --json` (exit 0) must NOT confirm port inactive
    for (const badStdout of ["", "not-json"]) {
      const badSvc = new TailscaleService({
        runner: async (_bin, args) => {
          const key = argsKey(args);
          if (key === "status --json") return ok(RUNNING_STATUS);
          if (key === "serve status --json") return ok(badStdout);
          return fail("handler does not exist");
        },
      });
      const res = await badSvc.configureServeForPort(false, 0, COMPANION_TAILSCALE_HTTPS_PORT);
      expect(res.portStatusConfirmed).toBe(false);
      expect(res.error).toBeTruthy();
      const own = await badSvc.inspectServePortOwnership(COMPANION_TAILSCALE_HTTPS_PORT, [
        "http://127.0.0.1:43122",
      ]);
      expect(own.ownership).toBe("unknown");
    }
  });
});
