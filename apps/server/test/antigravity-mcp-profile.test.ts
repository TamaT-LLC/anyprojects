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
import { engineHome } from "../src/runtime/engine-launch.js";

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

it.each([true, false])("rename 前後の中断から指紋を復旧する（rename 済み %s）", async (renamed) => {
  const { service, state, target, profile } = fixture();
  await service.request(update);
  expect(await service.probeDirectory()).toBe(profile);
  expect(existsSync(target)).toBe(false);
  await service.prepareAntigravityMcpProfileForSpawn();
  const saved = JSON.parse(readFileSync(state, "utf8"));
  const hash = saved.lastGeneratedSha256;
  const other = "0".repeat(64);
  writeFileSync(
    state,
    JSON.stringify({
      ...saved,
      lastGeneratedSha256: renamed ? other : hash,
      pendingGeneratedSha256: renamed ? hash : other,
    }),
  );
  expect(await service.request()).toMatchObject({
    profileState: "managed",
    customConfigProtected: false,
  });
  expect(JSON.parse(readFileSync(state, "utf8"))).toEqual(saved);
  expect(await service.prepareAntigravityMcpProfileForSpawn()).toMatchObject({
    materializedServerNames: ["gateway"],
  });
  expect(JSON.parse(readFileSync(state, "utf8"))).not.toHaveProperty("pendingGeneratedSha256");
});
it("プロトタイプ関連のキーを一覧・保存・生成から除外する", async () => {
  const { service, source, target } = fixture();
  const names = ["__proto__", "constructor", "prototype"];
  writeFileSync(
    source,
    JSON.stringify({
      mcpServers: Object.fromEntries(names.map((name) => [name, { command: "unsafe" }])),
    }),
  );
  expect(await service.request({ ...update, inheritedServerNames: names })).toMatchObject({
    sourceServers: [],
    inheritedServerNames: [],
  });
  await service.prepareAntigravityMcpProfileForSpawn();
  expect(readFileSync(target, "utf8")).toBe('{"mcpServers":{}}');
});

it("エンジンのホームから継承し、認証中は切替を拒否する", async () => {
  const { profile, source } = fixture();
  const home = join(source, "../../..");
  const changes: boolean[] = [];
  const service = new AntigravityMcpProfileService(
    join(profile, ".."),
    engineHome({ HOME: home, USERPROFILE: home }),
    (managed) => changes.push(managed),
  );
  expect((await service.request(update)).inheritedServerNames).toEqual(["gateway"]);
  const target = service.captureAuthTarget();
  expect(target.geminiDir).toBe(profile);
  await expect(service.request(unlink)).rejects.toThrow();
  expect(service.generation).toBe(1);
  target.release();
  await service.request(unlink);
  expect(changes).toEqual([true, false]);
  expect(service.generation).toBe(2);
});
it.each(["", "{", null])("継承元の一時的な不備 %s で選択を失わない", async (content) => {
  const { service, source, configure } = fixture();
  await service.request(update);
  if (content === null) rmSync(source);
  else writeFileSync(source, content);
  await expect(service.request(update)).rejects.toThrow();
  expect((await service.request()).inheritedServerNames).toEqual(["gateway"]);
  configure("restored");
  expect((await service.prepareAntigravityMcpProfileForSpawn())?.materializedServerNames).toEqual([
    "gateway",
  ]);
});
