import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { postinst, postrm } from "./package-deb.mjs";
import { appRun, linuxOptions } from "./package-linux.mjs";
import { signChecksums } from "./sign-checksums.mjs";

test("Linux packaging targets", () => {
  assert.deepEqual(linuxOptions(["--", "--arch", "arm64"]), { arch: "arm64", appImage: true });
  assert.deepEqual(linuxOptions(["--arch", "x64", "--skip-appimage"]), {
    arch: "x64",
    appImage: false,
  });
  assert.throws(() => linuxOptions(["--arch", "ia32"]));
});

test("AppRun preserves UI arguments in paths with spaces", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "app run "));
  try {
    writeFileSync(path.join(dir, "AppRun"), appRun, { mode: 0o755 });
    writeFileSync(path.join(dir, "AnyProjects"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    const args = ["--test", "/some dir"];
    const result = execFileSync(path.join(dir, "AppRun"), args, { encoding: "utf8" });
    assert.deepEqual(result.trim().split("\n"), args);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("署名は版を含むチェックサムファイルの全バイトに対応する", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const bytes = Buffer.from("# version 1.0.0\n");
  const signed = JSON.parse(
    signChecksums(bytes, privateKey.export({ format: "pem", type: "pkcs8" }), "key1"),
  );
  assert.equal(signed.keyId, "key1");
  assert.ok(verify(null, bytes, publicKey, Buffer.from(signed.signature, "base64")));
});
test("Debian のメンテナスクリプトをシェルで構文検査する", () => {
  for (const input of [postinst, postrm]) execFileSync("/bin/sh", ["-n"], { input });
});
