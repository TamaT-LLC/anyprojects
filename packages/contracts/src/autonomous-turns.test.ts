import { expect, it } from "vitest";
import {
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  isAutonomousTurnLimitEnabled,
  isValidAutonomousTurnLimit,
} from "./domain.js";
import { REMOTE_COMMAND_ACCESS } from "./remote.js";

it("defaults to unlimited and permits only integer caps from 1 to 100", () => {
  expect(DEFAULT_MAX_AUTONOMOUS_TURNS).toBe(0);
  expect(isAutonomousTurnLimitEnabled(0)).toBe(false);
  for (const limit of [1, 2, 100]) expect(isAutonomousTurnLimitEnabled(limit)).toBe(true);
  for (const limit of [0, 1, 100]) expect(isValidAutonomousTurnLimit(limit)).toBe(true);
  for (const limit of [-1, 101, NaN, 1.5]) expect(isValidAutonomousTurnLimit(limit)).toBe(false);
  expect(REMOTE_COMMAND_ACCESS.ResumeAutonomousLoop).toBe("supervisor");
  expect(REMOTE_COMMAND_ACCESS.UpdateProjectSettings).toBe("full");
});
