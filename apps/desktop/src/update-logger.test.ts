import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createUpdateLogger } from "./update-logger.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ap-updater-log-"));
  file = path.join(dir, "logs", "desktop-updater.log");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("新規・既存とも 0600 にして一行ずつ追記する", () => {
  const log = createUpdateLogger(dir);
  const fields = {
    deferredReason: "unsaved_drafts",
    staleDaemonOnly: true,
    relaunchRequired: false,
  };
  log("start", fields);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject(fields);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  chmodSync(file, 0o644);
  log("done");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).event),
  ).toEqual(["start", "done"]);
});
it("シンボリックリンクと書込不能な配置を無視する", () => {
  mkdirSync(path.dirname(file));
  const other = path.join(dir, "other");
  writeFileSync(other, "untouched");
  symlinkSync(other, file);
  expect(() => createUpdateLogger(dir)("start")).not.toThrow();
  expect(readFileSync(other, "utf8")).toBe("untouched");
  expect(() => createUpdateLogger(other)("start")).not.toThrow();
});
it("logs ディレクトリのシンボリックリンクをたどらない", () => {
  const other = path.join(dir, "other");
  mkdirSync(other);
  symlinkSync(other, path.dirname(file), "dir");
  createUpdateLogger(dir)("start");
  expect(readdirSync(other)).toEqual([]);
});
it("1 MiB を超えたら一世代だけ残す", () => {
  const log = createUpdateLogger(dir);
  log("start");
  for (const c of ["a", "b"]) {
    const contents = c.repeat(1024 * 1024);
    writeFileSync(file, contents);
    log("next");
    expect(readFileSync(`${file}.1`, "utf8")).toBe(contents);
    expect(JSON.parse(readFileSync(file, "utf8")).event).toBe("next");
  }
  expect(readdirSync(path.dirname(file))).toHaveLength(2);
});
it("許可したフィールドだけに絞りトークン・URL・ホーム・改行を除去する", () => {
  const log = createUpdateLogger(dir);
  const root = path.join(homedir(), "AnyProjects.app");
  const details = {
    root,
    env: { secret: "secret" },
    status: { secret: "secret" },
    plist: "secret",
    stderr: `apd_remote-1\r\n${"x".repeat(2048)}`,
    error: Object.assign(new Error("apl_local-2\nhttps://example.com/?private=secret"), {
      code: "EROFS",
      syscall: "access",
      path: root,
      secret: "secret",
    }),
  };
  log("failed", details);
  const text = readFileSync(file, "utf8");
  expect(text).not.toMatch(/secret|apd_|apl_|example\.com/);
  expect(text).not.toContain(homedir());
  const line = JSON.parse(text);
  expect(line.error).toMatchObject({ code: "EROFS", syscall: "access", path: line.root });
  expect(line.root).toBe("~/AnyProjects.app");
  expect(line.stderr.length).toBe(1024);
  expect(line.stderr).toContain("[redacted]");
  expect(line.error.message).toContain("[redacted]");
  expect(line.event).toBe("failed");
  expect(new Date(line.time).toISOString()).toBe(line.time);
  expect(line.stderr + line.error.message).not.toMatch(/[\r\n]/);
  log("launchctl", { stderr: "<plist><key>secret</key></plist>", error: "PATH=secret" });
  expect(readFileSync(file, "utf8")).not.toContain("secret");
});
