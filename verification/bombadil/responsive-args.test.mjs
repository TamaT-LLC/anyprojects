import assert from "node:assert/strict";
import test from "node:test";
import { responsiveArgs } from "./responsive-args.mjs";

for (const separator of [" ", "="]) {
  test(`追加実行は起動オプションを維持して画面寸法・時間・出力先を更新する（区切り「${separator}」）`, () => {
    const flag = (name, value) => (separator === "=" ? [`${name}=${value}`] : [name, value]);
    const launch = ["--no-sandbox", "--headless", ...flag("--launch-option", "--disable-gpu")];
    const raw = [
      ...flag("--width", "1280"),
      ...launch,
      ...flag("--height", "800"),
      ...flag("--time-limit", "30s"),
      ...flag("--output-path", "trace=1"),
    ];
    assert.deepEqual(responsiveArgs(raw, 390, 844, "ja"), [
      ...launch,
      "--output-path",
      "trace=1-390-ja",
      "--width",
      "390",
      "--height",
      "844",
      "--time-limit",
      "6s",
    ]);
  });
}
