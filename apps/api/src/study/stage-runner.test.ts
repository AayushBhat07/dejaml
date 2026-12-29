import { ResourceBudgetSchema } from "@dejaml/contracts";
import { describe, expect, it } from "vitest";

import { errorText } from "./stage-runner.js";

describe("errorText", () => {
  it("names the wrong value of a schema error instead of dumping JSON", () => {
    const limits = { cpus: 2, memoryMb: 4_096, pids: 256, timeoutSeconds: 14_400, networkDuringRun: false };
    const text = errorText(ResourceBudgetSchema.safeParse(limits).error);
    expect(text).toMatch(/^timeoutSeconds: .*3600/u);
    expect(text).not.toContain("{");
  });
});
