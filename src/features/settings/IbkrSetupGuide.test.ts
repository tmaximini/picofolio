import { describe, expect, it } from "vitest";
import { FLEX_SECTIONS } from "@/lib/ibkr/flexParser";
import { FLEX_AI_PROMPT } from "./IbkrSetupGuide";

describe("FLEX_AI_PROMPT", () => {
  it("fits IBKR's 200-char AI prompt box", () => {
    expect(FLEX_AI_PROMPT.length).toBeLessThanOrEqual(200);
  });

  it("includes a clean query name, all six sections, and avoids 'all fields' timeouts", () => {
    expect(FLEX_AI_PROMPT).toContain("named picofolio");
    expect(FLEX_AI_PROMPT.toLowerCase()).not.toContain("all fields");
    for (const sec of FLEX_SECTIONS) {
      expect(FLEX_AI_PROMPT).toContain(sec.label);
    }
  });
});
