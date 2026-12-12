import { ALL_ENGINE_IDS } from "@anyprojects/contracts";
import { probeEngineInitialize } from "./probe.js";

async function main(): Promise<void> {
  console.log("Running AnyProjects Phase 0 ACP Conformance Probe...\n");

  const reports = await Promise.all(
    ALL_ENGINE_IDS.map((engine) => probeEngineInitialize(engine)),
  );

  for (const report of reports) {
    if (!report.ok || !report.caps) {
      console.log(
        `[FAIL] ${report.engine} (${report.durationMs}ms): ${report.error ?? "unknown error"}`,
      );
      continue;
    }
    const c = report.caps;
    console.log(
      `[PASS] ${report.engine} -> ${c.agentName} v${c.agentVersion} (${report.durationMs}ms)`,
    );
    console.log(
      `       ACP v${c.protocolVersion} | load=${c.load} resume=${c.resume} fork=${c.fork} additionalDirs=${c.additionalDirs}`,
    );
    console.log(
      `       sysPrompt=${c.systemPrompt} | mcp(stdio=true, http=${c.mcp.http}, sse=${c.mcp.sse}) | cancel=${c.cancelSemantics} | midTurn=${c.midTurnInject}`,
    );
    if (report.preInitVendorNotifications.length > 0) {
      console.log(
        `       pre-init vendor notifications absorbed: ${report.preInitVendorNotifications.join(", ")}`,
      );
    }
  }

  const failed = reports.filter((r) => !r.ok);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

void main();
