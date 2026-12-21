import { spawnSync } from "node:child_process";
import path from "node:path";

export interface CodesignCommandResult {
  readonly error?: Error | undefined;
  readonly status: number | null;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
}

export type CodesignRunner = (args: readonly string[]) => CodesignCommandResult;

export interface DeveloperIdSignatureInfo {
  readonly valid: boolean;
  readonly teamId: string | null;
  readonly isAdhoc: boolean;
  readonly hasDeveloperIdAuthority: boolean;
  readonly hasTimestamp: boolean;
  readonly hasRuntimeFlag: boolean;
}

export type BinarySigningAction =
  | "skip_bundle_main"
  | "preserve_vendor"
  | "sign_with_entitlements"
  | "sign_plain";

export interface SignatureAuditSummary {
  readonly appTeam: string;
  readonly totalCount: number;
  readonly firstPartyCount: number;
  readonly preservedVendorCount: number;
  readonly vendorTeams: readonly string[];
}

function defaultCodesignRunner(args: readonly string[]): CodesignCommandResult {
  const result = spawnSync("codesign", args, { encoding: "utf8" });
  return {
    error: result.error,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function isStrictSubpath(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Returns `true` iff `file` is strictly inside `<app>/Contents/Resources/app/node_modules`
 * and is NOT a `.node` native addon (native `.node` addons are `dlopen`'d in-process by
 * Electron and must still be signed with the app's own identity).
 */
export function isNodeModulesVendorExecutable(app: string, file: string): boolean {
  const nodeModulesRoot = path.join(app, "Contents", "Resources", "app", "node_modules");
  return isStrictSubpath(nodeModulesRoot, file) && !file.toLowerCase().endsWith(".node");
}

export function isBundleMainExecutable(file: string): boolean {
  const normalized = file.replaceAll("\\", "/");
  return (
    /(?:^|\/)([^/]+)\.app\/Contents\/MacOS\/\1$/.test(normalized) ||
    /(?:^|\/)([^/]+)\.framework\/(?:Versions\/[^/]+\/)?\1$/.test(normalized)
  );
}

export function parseDeveloperIdSignatureInfo(stderr: string): DeveloperIdSignatureInfo {
  const isAdhoc = /^Signature=adhoc/m.test(stderr);
  const hasDeveloperIdAuthority = /^Authority=Developer ID Application:/m.test(stderr);
  const teamId = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1] ?? null;
  const hasTimestamp = /^Timestamp=\S/m.test(stderr);
  const hasRuntimeFlag = /^CodeDirectory .*flags=0x[\da-f]+\([^)\n]*\bruntime\b/im.test(stderr);
  return {
    valid: !isAdhoc && hasDeveloperIdAuthority && teamId !== null && hasTimestamp && hasRuntimeFlag,
    teamId,
    isAdhoc,
    hasDeveloperIdAuthority,
    hasTimestamp,
    hasRuntimeFlag,
  };
}

/**
 * Returns `true` iff `file` passes `codesign --verify --strict` AND carries a non-adhoc
 * `Developer ID Application` signature with a 10-character `TeamIdentifier`, a secure
 * `Timestamp`, and the Hardened Runtime (`runtime`) flag.
 */
export function hasValidDeveloperIdRuntimeSignature(
  file: string,
  runCodesign: CodesignRunner = defaultCodesignRunner,
): boolean {
  const verify = runCodesign(["--verify", "--strict", file]);
  if (verify.error || verify.status !== 0) {
    return false;
  }
  const inspect = runCodesign(["-dv", "--verbose=2", file]);
  if (inspect.error || inspect.status !== 0) {
    return false;
  }
  return parseDeveloperIdSignatureInfo(inspect.stderr ?? "").valid;
}

export function resolveBinarySigningAction(
  app: string,
  file: string,
  runCodesign: CodesignRunner = defaultCodesignRunner,
): BinarySigningAction {
  if (isBundleMainExecutable(file)) {
    return "skip_bundle_main";
  }
  if (isNodeModulesVendorExecutable(app, file)) {
    return hasValidDeveloperIdRuntimeSignature(file, runCodesign)
      ? "preserve_vendor"
      : "sign_with_entitlements";
  }
  return "sign_plain";
}

export function auditSignedMachOBinaries(
  app: string,
  binaries: readonly string[],
  runCodesign: CodesignRunner = defaultCodesignRunner,
): SignatureAuditSummary {
  const appInspect = runCodesign(["-dv", "--verbose=2", app]);
  if (appInspect.error) {
    throw appInspect.error;
  }
  const appStderr = appInspect.stderr ?? "";
  const appInfo = parseDeveloperIdSignatureInfo(appStderr);
  if (appInspect.status !== 0 || !appInfo.valid || !appInfo.teamId) {
    throw new Error(`アプリバンドルの Developer ID 署名の検証に失敗しました: ${app}\n${appStderr}`);
  }
  const appTeam = appInfo.teamId;

  if (binaries.length === 0) {
    throw new Error("検証対象の Mach-O ファイルがありません");
  }

  let firstPartyCount = 0;
  let preservedVendorCount = 0;
  const vendorTeams = new Set<string>();

  for (const file of binaries) {
    const verify = runCodesign(["--verify", "--strict", file]);
    if (verify.error) {
      throw verify.error;
    }
    if (verify.status !== 0) {
      throw new Error(`codesign --verify --strict に失敗しました: ${file}\n${verify.stderr ?? ""}`);
    }

    const inspect = runCodesign(["-dv", "--verbose=2", file]);
    if (inspect.error) {
      throw inspect.error;
    }
    const stderr = inspect.stderr ?? "";
    const info = parseDeveloperIdSignatureInfo(stderr);
    if (inspect.status !== 0 || !info.valid || !info.teamId) {
      throw new Error(`Developer ID 署名の検証に失敗しました: ${file}\n${stderr}`);
    }

    if (isNodeModulesVendorExecutable(app, file)) {
      if (info.teamId === appTeam) {
        firstPartyCount += 1;
      } else {
        preservedVendorCount += 1;
        vendorTeams.add(info.teamId);
      }
    } else {
      if (info.teamId !== appTeam) {
        throw new Error(
          `TeamIdentifier が一致しません (${info.teamId} !== ${appTeam}): ${file}\n${stderr}`,
        );
      }
      firstPartyCount += 1;
    }
  }

  return {
    appTeam,
    totalCount: binaries.length,
    firstPartyCount,
    preservedVendorCount,
    vendorTeams: [...vendorTeams].sort(),
  };
}

export function hasAllowJitEntitlement(entitlementsXml: string): boolean {
  return /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\s*\/>/.test(entitlementsXml);
}
