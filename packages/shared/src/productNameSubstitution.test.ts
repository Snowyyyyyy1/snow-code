import { describe, expect, it } from "vite-plus/test";

import { substituteProductCopy } from "./productNameSubstitution.ts";

describe("substituteProductCopy", () => {
  it("renames the product and the CLI in code spans only", () => {
    expect(
      substituteProductCopy(
        "Another T3 Code server (for example `t3 serve`) holds this T3 home. Use `npx t3@latest` if `t3` is missing.",
      ),
    ).toBe(
      "Another Snow Code server (for example `snw serve`) holds this T3 home. Use `npx @snowyy/snw@latest` if `snw` is missing.",
    );
    expect(substituteProductCopy("Ein anderer T3-Code-Server")).toBe(
      "Ein anderer Snow-Code-Server",
    );
  });

  it("leaves T3 Connect, env vars, and prose mentions of t3 alone", () => {
    const untouched = "T3 Connect needs T3CODE_HOME and `t3code://` links; t3 is a word here.";
    expect(substituteProductCopy(untouched)).toBe(untouched);
  });
});
