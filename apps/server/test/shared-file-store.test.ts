import { MAX_SHARED_FILE_BYTES, SHARED_FILE_SHARE_MS } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import { isAllowedSharedFilePath, SharedFileStore } from "../src/ws/shared-file-store.js";

describe("shared file store", () => {
  it("keeps content out of list metadata and scopes reads to project and paired device", () => {
    const store = new SharedFileStore(() => 1000);
    const result = store.share({
      projectId: "one",
      deviceId: "phone",
      path: "/repo/a.ts",
      text: "local content",
    });
    if (!result || result === "limit") throw new Error("Expected saved snapshot");
    const { file: share } = result;
    expect(store.list("one", "phone")).toEqual([share]);
    expect(JSON.stringify(store.list("one", "phone"))).not.toContain("local content");
    expect(store.list("one", "other")).toEqual([]);
    expect(store.read(share.id, "two", "phone")).toBeNull();
    expect(store.read(share.id, "one", "other")).toBeNull();
    expect(store.read(share.id, "one", "phone")).toMatchObject({
      text: "local content",
      ttlMs: 300000,
    });
    expect(store.revoke(share.id, "two")).toBeNull();
    expect(store.revoke(share.id, "one")).toEqual(share);
    expect(store.read(share.id, "one", "phone")).toBeNull();
  });

  it("replaces the previous snapshot for the same file and device without consuming a second slot", () => {
    const store = new SharedFileStore(() => 1000);
    const input = { projectId: "one", deviceId: "phone", path: "/repo/a.ts", text: "old" };
    const old = store.share(input);
    if (!old || old === "limit") throw new Error("Expected initial snapshot");
    const replacement = store.share({ ...input, text: "new" });
    if (!replacement || replacement === "limit") throw new Error("Expected replacement snapshot");
    expect(replacement.replacedId).toBe(old.file.id);
    expect(store.read(old.file.id, "one", "phone")).toBeNull();
    expect(store.read(replacement.file.id, "one", "phone")).toMatchObject({ text: "new" });
    for (let i = 0; i < 15; i++) {
      expect(store.share({ ...input, path: `/repo/${i}.ts` })).not.toBe("limit");
    }
    expect(store.share({ ...input, path: "/repo/another.ts" })).toBe("limit");
    expect(store.share({ ...input, projectId: "other" })).not.toBe("limit");
  });

  it("limits bytes, expires copies, and only accepts text paths within a registered scope", () => {
    let now = 1000;
    const store = new SharedFileStore(() => now);
    const input = { projectId: "one", deviceId: "phone", path: "/repo/a.ts", text: "ready" };
    expect(store.share({ ...input, text: "日".repeat(MAX_SHARED_FILE_BYTES / 2) })).toBeNull();
    const result = store.share(input);
    if (!result || result === "limit") throw new Error("Expected saved snapshot");
    const { file: share } = result;
    now += SHARED_FILE_SHARE_MS;
    expect(store.read(share.id, "one", "phone")).toBeNull();
    expect(store.list("one")).toEqual([]);
    expect(isAllowedSharedFilePath("/repo/src/a.ts", ["/repo"])).toBe(true);
    for (const path of [
      "/repo-other/a.ts",
      "/repo/../a.ts",
      "/repo/.env.txt",
      "/repo/secret.txt",
      "/repo/a.pdf",
    ]) {
      expect(isAllowedSharedFilePath(path, ["/repo"])).toBe(false);
    }
  });
});
