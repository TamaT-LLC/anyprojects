import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEngineSpawnSpec } from "@anyprojects/acp-adapters";
import {
  type AntigravityMcpRequest,
  isClientFrameAllowedForAuthContext as allowed,
  LOCAL_AUTH_CONTEXT,
} from "@anyprojects/contracts";
import { afterEach, expect, it } from "vitest";
import { AntigravityMcpProfileService } from "../src/runtime/antigravity-mcp-profile.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const update = {
  mode: "managed_profile",
  inheritedServerNames: ["gateway", "anyprojects", "gateway"],
} as const;
const unlink = { ...update, action: "unlink" } as const;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ap-mcp-"));
  roots.push(root);
  const service = new AntigravityMcpProfileService(root, root);
  const profile = join(root, "antigravity-profile");
  const target = join(profile, "config", "mcp_config.json");
  const source = join(root, ".gemini", "config", "mcp_config.json");
  mkdirSync(join(root, ".gemini", "config"), { recursive: true });
  const configure = (secret: string) =>
    writeFileSync(
      source,
      JSON.stringify({
        mcpServers: {
          gateway: { httpUrl: `https://example.org/?secret=${secret}`, headers: { token: secret } },
          other: { command: secret, env: { key: secret } },
          anyprojects: { command: secret },
          "/unsafe": {},
        },
      }),
    );
  configure("hidden");
  return {
    service,
    profile,
    target,
    source,
    configure,
    state: join(root, "antigravity-mcp-state.json"),
  };
}
it("ホストの選択項目だけを起動時に再読込し、秘密を状態と応答に含めない", async () => {
  const { service, profile, target, configure, state } = fixture();
  expect(await service.prepareAntigravityMcpProfileForSpawn()).toBeUndefined();
  const result = await service.request(update);
  expect(result.profileState).toBe("missing");
  expect(result.inheritedServerNames).toEqual(["gateway"]);
  expect(result.sourceServers).toEqual([
    { name: "gateway", transport: "http" },
    { name: "other", transport: "stdio" },
    { name: "anyprojects", transport: "stdio", reserved: true },
  ]);
  expect(JSON.stringify(result)).not.toContain("hidden");
  writeFileSync(target, " ");
  expect((await service.request()).profileState).toBe("empty_zero_bytes");
  configure("rotated");
  expect(await service.prepareAntigravityMcpProfileForSpawn()).toEqual({
    geminiDir: profile,
    materializedServerNames: ["gateway"],
  });
  expect(JSON.parse(readFileSync(target, "utf8")).mcpServers).toEqual({
    gateway: { httpUrl: "https://example.org/?secret=rotated", headers: { token: "rotated" } },
  });
  expect(readFileSync(state, "utf8")).not.toContain("rotated");
  if (process.platform !== "win32")
    for (const path of [target, state]) expect(statSync(path).mode & 0o777).toBe(0o600);
  expect((await service.request()).profileState).toBe("managed");
  expect(
    buildEngineSpawnSpec("antigravity", { geminiDir: profile, additionalDirs: ["repo"] }).args,
  ).toEqual([
    "acp",
    "--stdio",
    "--process-per-session",
    "--gemini-dir",
    profile,
    "--add-dir",
    "repo",
  ]);
  expect((await service.request(unlink)).mode).toBe("default_user");
  expect(existsSync(target)).toBe(false);
});
it.each([
  ["{}", "custom"],
  ["{", "invalid"],
])("変更済み設定 %s を起動と解除で保護する", async (data, profileState) => {
  const { service, target } = fixture();
  await service.request(update);
  await service.prepareAntigravityMcpProfileForSpawn();
  writeFileSync(target, data);
  expect(await service.request()).toMatchObject({ profileState, customConfigProtected: true });
  await expect(service.prepareAntigravityMcpProfileForSpawn()).rejects.toThrow();
  await service.request(unlink);
  expect(readFileSync(target, "utf8")).toBe(data);
});
it.skipIf(process.platform === "win32")("リンク先を変更しない", async () => {
  const { service, target, source } = fixture();
  await service.request(update);
  symlinkSync(source, target);
  await expect(service.prepareAntigravityMcpProfileForSpawn()).rejects.toThrow();
  await service.request(unlink);
  expect(readFileSync(source, "utf8")).toContain("hidden");
});
it("両要求を local と暗号化された full に限定する", () => {
  const remote = { mode: "remote", scope: "full", deviceName: "test", deviceId: "test" } as const;
  for (const request of [
    { t: "requestAntigravityMcpStatus", requestId: "id" },
    { t: "updateAntigravityMcpInheritance", requestId: "id", ...update },
  ] satisfies AntigravityMcpRequest[]) {
    expect(allowed(request, LOCAL_AUTH_CONTEXT)).toBe(true);
    expect(allowed(request, remote, "e2ee")).toBe(true);
    expect(allowed(request, remote, "direct_remote")).toBe(false);
    expect(allowed(request, { ...remote, scope: "supervisor" }, "e2ee")).toBe(false);
  }
});
