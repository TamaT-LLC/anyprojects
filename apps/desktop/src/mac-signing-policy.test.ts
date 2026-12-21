import { describe, expect, it } from "vitest";
import {
  auditSignedMachOBinaries,
  type CodesignCommandResult,
  type CodesignRunner,
  hasAllowJitEntitlement,
  hasValidDeveloperIdRuntimeSignature,
  isNodeModulesVendorExecutable,
  parseDeveloperIdSignatureInfo,
  resolveBinarySigningAction,
} from "./mac-signing-policy.js";

const APP_PATH = "/tmp/release/AnyProjects-darwin-arm64/AnyProjects.app";
const APP_TEAM = "294R8V79PS";
const OPENAI_TEAM = "2DC432GLL2";
const ANTHROPIC_TEAM = "Q6L2SF6YDW";

function developerIdStderr(teamId: string, authorityName = "Example Corp"): string {
  return [
    "Executable=/example",
    "CodeDirectory v=20500 size=1000 flags=0x10000(runtime) hashes=10+7 location=embedded",
    `Authority=Developer ID Application: ${authorityName} (${teamId})`,
    "Authority=Developer ID Certification Authority",
    "Authority=Apple Root CA",
    "Timestamp=Dec 11, 2026 at 13:23:23",
    `TeamIdentifier=${teamId}`,
  ].join("\n");
}

function adhocStderr(): string {
  return [
    "Executable=/example",
    "CodeDirectory v=20400 size=200 flags=0x2(adhoc) hashes=4+2 location=embedded",
    "Signature=adhoc",
    "TeamIdentifier=not set",
  ].join("\n");
}

function makeRunner(
  responses: Readonly<
    Record<string, { readonly verify?: number; readonly dv: CodesignCommandResult }>
  >,
): CodesignRunner {
  return (args) => {
    const file = args.at(-1) ?? "";
    const entry = responses[file];
    if (!entry) {
      return { status: 1, stderr: `unexpected target: ${file}` };
    }
    if (args[0] === "--verify") {
      const status = entry.verify ?? 0;
      return { status, stderr: status === 0 ? "" : "code object is not signed at all" };
    }
    return entry.dv;
  };
}

describe("mac-signing-policy", () => {
  const codexHost = `${APP_PATH}/Contents/Resources/app/node_modules/.pnpm/@openai+codex/node_modules/@openai/codex/vendor/aarch64-apple-darwin/bin/codex-code-mode-host`;
  const claudeBin = `${APP_PATH}/Contents/Resources/app/node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-darwin-arm64/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`;
  const sqliteAddon = `${APP_PATH}/Contents/Resources/app/node_modules/better-sqlite3/prebuilds/darwin-arm64.node`;
  const processShim = `${APP_PATH}/Contents/Resources/app/native-bin/process-shim`;
  const electronHelper = `${APP_PATH}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib`;
  const appMain = `${APP_PATH}/Contents/MacOS/AnyProjects`;
  const unsignedVendorHelper = `${APP_PATH}/Contents/Resources/app/node_modules/some-tool/bin/helper`;

  it("classifies node_modules vendor executables separately from .node addons and first-party binaries", () => {
    expect(isNodeModulesVendorExecutable(APP_PATH, codexHost)).toBe(true);
    expect(isNodeModulesVendorExecutable(APP_PATH, claudeBin)).toBe(true);
    expect(isNodeModulesVendorExecutable(APP_PATH, unsignedVendorHelper)).toBe(true);
    expect(isNodeModulesVendorExecutable(APP_PATH, sqliteAddon)).toBe(false);
    expect(isNodeModulesVendorExecutable(APP_PATH, processShim)).toBe(false);
    expect(isNodeModulesVendorExecutable(APP_PATH, electronHelper)).toBe(false);
    expect(
      isNodeModulesVendorExecutable(APP_PATH, `${APP_PATH}/Contents/Resources/app/node_modules`),
    ).toBe(false);
    expect(
      isNodeModulesVendorExecutable(
        APP_PATH,
        `${APP_PATH}/Contents/Resources/app/node_modules_extra/tool/bin/helper`,
      ),
    ).toBe(false);
  });

  it("parses Developer ID signature metadata strictly", () => {
    const valid = parseDeveloperIdSignatureInfo(developerIdStderr(OPENAI_TEAM, "OpenAI OpCo, LLC"));
    expect(valid.valid).toBe(true);
    expect(valid.teamId).toBe(OPENAI_TEAM);

    expect(parseDeveloperIdSignatureInfo(adhocStderr()).valid).toBe(false);
    expect(
      parseDeveloperIdSignatureInfo(
        developerIdStderr(OPENAI_TEAM).replace("Timestamp=Dec 11, 2026 at 13:23:23", ""),
      ).valid,
    ).toBe(false);
    expect(
      parseDeveloperIdSignatureInfo(
        developerIdStderr(OPENAI_TEAM).replace("flags=0x10000(runtime)", "flags=0x0(none)"),
      ).valid,
    ).toBe(false);
    expect(
      parseDeveloperIdSignatureInfo(
        developerIdStderr(OPENAI_TEAM).replace("Developer ID Application:", "Apple Development:"),
      ).valid,
    ).toBe(false);
  });

  it("preserves pre-signed vendor executables, signs unsigned vendor helpers with entitlements, and signs .node/first-party plainly", () => {
    const runner = makeRunner({
      [codexHost]: {
        dv: { status: 0, stderr: developerIdStderr(OPENAI_TEAM, "OpenAI OpCo, LLC") },
      },
      [claudeBin]: {
        dv: { status: 0, stderr: developerIdStderr(ANTHROPIC_TEAM, "Anthropic PBC") },
      },
      [unsignedVendorHelper]: { verify: 1, dv: { status: 0, stderr: adhocStderr() } },
      [sqliteAddon]: { dv: { status: 0, stderr: adhocStderr() } },
      [processShim]: { dv: { status: 0, stderr: adhocStderr() } },
    });

    expect(hasValidDeveloperIdRuntimeSignature(codexHost, runner)).toBe(true);
    expect(hasValidDeveloperIdRuntimeSignature(unsignedVendorHelper, runner)).toBe(false);

    expect(resolveBinarySigningAction(APP_PATH, appMain, runner)).toBe("skip_bundle_main");
    expect(resolveBinarySigningAction(APP_PATH, codexHost, runner)).toBe("preserve_vendor");
    expect(resolveBinarySigningAction(APP_PATH, claudeBin, runner)).toBe("preserve_vendor");
    expect(resolveBinarySigningAction(APP_PATH, unsignedVendorHelper, runner)).toBe(
      "sign_with_entitlements",
    );
    expect(resolveBinarySigningAction(APP_PATH, sqliteAddon, runner)).toBe("sign_plain");
    expect(resolveBinarySigningAction(APP_PATH, processShim, runner)).toBe("sign_plain");
    expect(resolveBinarySigningAction(APP_PATH, electronHelper, runner)).toBe("sign_plain");
  });

  it("audits first-party and .node binaries against appTeam while allowing valid third-party Developer ID vendor teams", () => {
    const runner = makeRunner({
      [APP_PATH]: { dv: { status: 0, stderr: developerIdStderr(APP_TEAM, "TamaT LLC") } },
      [codexHost]: {
        dv: { status: 0, stderr: developerIdStderr(OPENAI_TEAM, "OpenAI OpCo, LLC") },
      },
      [claudeBin]: {
        dv: { status: 0, stderr: developerIdStderr(ANTHROPIC_TEAM, "Anthropic PBC") },
      },
      [unsignedVendorHelper]: {
        dv: { status: 0, stderr: developerIdStderr(APP_TEAM, "TamaT LLC") },
      },
      [sqliteAddon]: { dv: { status: 0, stderr: developerIdStderr(APP_TEAM, "TamaT LLC") } },
      [processShim]: { dv: { status: 0, stderr: developerIdStderr(APP_TEAM, "TamaT LLC") } },
    });

    const summary = auditSignedMachOBinaries(
      APP_PATH,
      [codexHost, claudeBin, unsignedVendorHelper, sqliteAddon, processShim],
      runner,
    );
    expect(summary).toEqual({
      appTeam: APP_TEAM,
      totalCount: 5,
      firstPartyCount: 3,
      preservedVendorCount: 2,
      vendorTeams: [OPENAI_TEAM, ANTHROPIC_TEAM],
    });
  });

  it("rejects TeamIdentifier mismatch on .node addons or first-party binaries, and rejects invalid vendor signatures", () => {
    const wrongSqliteRunner = makeRunner({
      [APP_PATH]: { dv: { status: 0, stderr: developerIdStderr(APP_TEAM) } },
      [sqliteAddon]: { dv: { status: 0, stderr: developerIdStderr(OPENAI_TEAM) } },
    });
    expect(() => auditSignedMachOBinaries(APP_PATH, [sqliteAddon], wrongSqliteRunner)).toThrow(
      /TeamIdentifier が一致しません/,
    );

    const wrongFirstPartyRunner = makeRunner({
      [APP_PATH]: { dv: { status: 0, stderr: developerIdStderr(APP_TEAM) } },
      [processShim]: { dv: { status: 0, stderr: developerIdStderr(OPENAI_TEAM) } },
    });
    expect(() => auditSignedMachOBinaries(APP_PATH, [processShim], wrongFirstPartyRunner)).toThrow(
      /TeamIdentifier が一致しません/,
    );

    const brokenVendorVerifyRunner = makeRunner({
      [APP_PATH]: { dv: { status: 0, stderr: developerIdStderr(APP_TEAM) } },
      [codexHost]: { verify: 1, dv: { status: 0, stderr: developerIdStderr(OPENAI_TEAM) } },
    });
    expect(() => auditSignedMachOBinaries(APP_PATH, [codexHost], brokenVendorVerifyRunner)).toThrow(
      /codesign --verify --strict/,
    );
  });

  it("detects com.apple.security.cs.allow-jit entitlement in codesign XML output", () => {
    expect(
      hasAllowJitEntitlement(
        '<?xml version="1.0"?><plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>',
      ),
    ).toBe(true);
    expect(
      hasAllowJitEntitlement(
        '<?xml version="1.0"?><plist><dict><key>com.apple.security.cs.allow-jit</key><false/></dict></plist>',
      ),
    ).toBe(false);
    expect(hasAllowJitEntitlement("")).toBe(false);
  });
});
