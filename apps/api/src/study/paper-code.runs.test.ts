import { describe, expect, it } from "vitest";

import { DEFAULT_CONDITION } from "./condition.js";
import { fewerRuns, runsLeftToCode } from "./paper-code.js";

describe("papers that average several runs", () => {
  const study = (planOut: Parameters<typeof runsLeftToCode>[0]["planOut"]) =>
    ({
      target: null,
      condition: DEFAULT_CONDITION,
      paperOut: { result: { claim: { runsAveraged: 10 } } },
      planOut,
    }) as unknown as Parameters<typeof runsLeftToCode>[0];

  it("leaves the averaging to code unless the command already makes the paper's runs", () => {
    expect(runsLeftToCode(study(null))).toBe(10);
    expect(runsLeftToCode(study({ workshop: { outcome: "frozen", runsInCommand: 1 } }))).toBe(10);
    expect(runsLeftToCode(study({ workshop: { outcome: "frozen", runsInCommand: 10 } }))).toBeNull();
    expect(runsLeftToCode({ ...study(null), target: {} })).toBeNull();
  });

  it("states how many runs stand behind a result that averages fewer than the paper", () => {
    expect(fewerRuns(10, 1)).toMatch(/is one run$/u);
    expect(fewerRuns(10, 4)).toMatch(/averages 4$/u);
    expect(fewerRuns(10, 10)).toBeNull();
    expect(fewerRuns(null, 1)).toBeNull();
  });
});
