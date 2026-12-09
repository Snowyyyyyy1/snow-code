import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-dom-test-environment");

describe("t3code/no-dom-test-environment", () => {
  rule.valid("allows similarly named packages", 'import "jsdom-helper";');
  // Split the pragma token so Vitest does not switch this test file itself to jsdom.
  rule.invalid("rejects line pragmas", ["// @vitest", "environment jsdom\nexport {};"].join("-"));
  rule.invalid("rejects jsdom imports", 'import { JSDOM } from "jsdom";');
  rule.invalid("rejects dynamic imports", 'const dom = import("happy-dom");');
  rule.invalid("rejects CommonJS imports", 'const dom = require("jsdom");');
  rule.invalid("rejects re-exports", 'export { JSDOM } from "jsdom";');
});
