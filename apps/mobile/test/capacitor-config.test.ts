import { expect, it } from "vitest";
import config from "../capacitor.config.js";

it("iOS だけでピンチによる拡大・縮小を有効にする", () => {
  expect(config.ios?.zoomEnabled).toBe(true);
  expect(config).not.toHaveProperty("zoomEnabled");
  expect(config).not.toHaveProperty("android.zoomEnabled");
});
