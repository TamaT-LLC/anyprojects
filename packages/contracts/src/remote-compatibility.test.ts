import { expect, it } from "vitest";
import { evaluateRemoteHostCompatibility as evaluate } from "./remote-compatibility.js";

const desktop = { desktopVersion: "0.3.1", desktopBuildId: "abc", desktopWsProtocolVersion: 1 };
const current = {
  version: "0.3.1",
  buildId: "abc",
  wsProtocolVersion: 1,
  capabilities: ["privileged_commands"],
};
it.each([
  [null, "unknown", "unknown", "unknown", []],
  [{ version: "invalid" }, "unknown", "unknown", "unknown", []],
  [current, "compatible", "match", "none", []],
  [{ ...current, version: "0.3.1+dev", buildId: "def" }, "compatible", "match", "either", []],
  [
    { version: "v0.2.1", protocolVersion: 2 },
    "compatible",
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
