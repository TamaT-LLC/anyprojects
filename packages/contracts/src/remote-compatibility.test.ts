import { expect, it } from "vitest";
import { evaluateRemoteHostCompatibility as evaluate } from "./remote-compatibility.js";

const desktop = {
  desktopVersion: "0.3.1",
  desktopBuildId: "8ab53e6-macos111111",
  desktopWsProtocolVersion: 1,
};
const current = {
  version: "0.3.1",
  buildId: "8ab53e6-macos111111",
  wsProtocolVersion: 1,
  capabilities: ["privileged_commands"],
};
it.each([
  [null, "unknown", "unknown", "unknown", []],
  [{ version: "invalid" }, "unknown", "unknown", "unknown", []],
  [{ ...current, buildId: "8ab53e6-linux222222" }, "compatible", "match", "none", []],
  [{ ...current, buildId: "8ab53e6f-linux222" }, "compatible", "match", "none", []],
  [{ ...current, buildId: "8ab53e7-linux222" }, "compatible", "match", "either", []],
  [{ ...current, buildId: "custom" }, "compatible", "match", "none", []],
  [{ version: "0.4.0" }, "unknown", "desktop_older", "unknown", ["ws_protocol"]],
  [current, "compatible", "match", "none", []],
  [
    { ...current, version: "0.3.1+dev", buildId: "deadbee-bbb" },
    "compatible",
    "match",
    "either",
    [],
  ],
  [
    { version: "v0.2.1", protocolVersion: 2 },
    "unknown",
    "remote_older",
    "remote",
    ["ws_protocol", "privileged_commands"],
  ],
  [{ version: "0.3.1" }, "unknown", "match", "unknown", ["ws_protocol"]],
  [{ ...current, version: "0.3.10" }, "compatible", "desktop_older", "desktop", []],
  [{ ...current, version: "0.3.1-beta.2" }, "compatible", "remote_older", "remote", []],
  [{ ...current, version: "1.0.0" }, "incompatible", "desktop_older", "desktop", []],
  [{ ...current, wsProtocolVersion: 2 }, "incompatible", "match", "desktop", ["ws_protocol"]],
  [{ ...current, wsProtocolVersion: 0 }, "incompatible", "match", "remote", ["ws_protocol"]],
  [{ ...current, capabilities: [] }, "compatible", "match", "none", ["privileged_commands"]],
] as const)(
  "リモート %j の互換性",
  (remoteStatus, status, versionRelation, updateTarget, affectedFeatures) => {
    expect(evaluate({ ...desktop, remoteStatus })).toMatchObject({
      status,
      versionRelation,
      updateTarget,
      affectedFeatures,
      buildMismatch: updateTarget === "either",
    });
  },
);
it("Desktop の版が不明なら更新先を推定しない", () => {
  expect(evaluate({ ...desktop, desktopVersion: undefined, remoteStatus: current }).status).toBe(
    "unknown",
  );
});
it("不正な診断情報を比較・描画に渡さない", () => {
  for (const value of [123, {}, ["abc"], "a".repeat(65), "\u0000"]) {
    const remoteStatus = {
      version: value,
      buildId: value,
      wsProtocolVersion: NaN,
    } as unknown as typeof current;
    expect(evaluate({ ...desktop, remoteStatus })).toMatchObject({
      status: "unknown",
      remoteVersion: undefined,
      remoteBuildId: undefined,
      remoteWsProtocolVersion: undefined,
    });
  }
});
