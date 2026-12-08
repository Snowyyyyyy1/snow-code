// @effect-diagnostics nodeBuiltinImport:off
import { assert, describe, it } from "@effect/vitest";

import { planSnowCi, readWorkspace } from "../.github/scripts/snow-ci-plan.cjs";

const packages = readWorkspace();

describe("snow-ci-plan", () => {
  it("selects fast_path and skips i18n/electron/build-exe/knip for a scoped server edit", () => {
    const plan = planSnowCi(
      ["apps/server/src/bots/BotService.ts", "apps/server/src/bots/BotService.test.ts"],
      packages,
      false,
    );
    assert.strictEqual(plan.outputs.fast_path, true);
    assert.strictEqual(plan.outputs.i18n, false);
    assert.strictEqual(plan.outputs.knip, false);
    assert.strictEqual(plan.outputs.need_electron, false);
    assert.strictEqual(plan.outputs.build_exe, false);
    assert.strictEqual(plan.outputs.graphql_server, true);
    assert.strictEqual(plan.outputs.graphql_github, false);
    assert.strictEqual(plan.outputs.graphql_linear, false);
    assert.strictEqual(plan.outputs.test_server, true);
    assert.include(plan.outputs.typecheck_packages, "t3");
  });

  it("enables i18n and web tests on web UI edits while staying on fast_path", () => {
    const plan = planSnowCi(["apps/web/src/components/bots/BotAvatar.tsx"], packages, false);
    assert.strictEqual(plan.outputs.fast_path, true);
    assert.strictEqual(plan.outputs.i18n, true);
    assert.strictEqual(plan.outputs.test_web, true);
    assert.strictEqual(plan.outputs.need_electron, false);
  });

  it("fails open to full suite on --full, null files, workflow edits, or desktop launch paths", () => {
    assert.strictEqual(
      planSnowCi(["apps/server/src/bots/BotService.ts"], packages, true).outputs.fast_path,
      false,
    );
    assert.strictEqual(planSnowCi(null, packages, false).outputs.fast_path, false);
    assert.strictEqual(
      planSnowCi([".github/workflows/snow-ci.yml"], packages, false).outputs.fast_path,
      false,
    );
    assert.strictEqual(
      planSnowCi(["apps/server/src/bin.ts"], packages, false).outputs.fast_path,
      false,
    );
    assert.strictEqual(
      planSnowCi(["apps/server/src/bin.ts"], packages, false).outputs.build_exe,
      true,
    );
  });

  it("keeps Rust and mobile native checks active even on fast_path", () => {
    const rustPlan = planSnowCi(["native/relay-quic/src/main.rs"], packages, false);
    assert.strictEqual(rustPlan.outputs.fast_path, true);
    assert.strictEqual(rustPlan.outputs.rust, true);

    const mobilePlan = planSnowCi(
      ["apps/mobile/modules/t3-host-key/ios/T3PinnedForwarder.swift"],
      packages,
      false,
    );
    assert.strictEqual(mobilePlan.outputs.fast_path, true);
    assert.strictEqual(mobilePlan.outputs.mobile_native, true);
    assert.strictEqual(mobilePlan.outputs.test_mobile, true);
    assert.notInclude(mobilePlan.outputs.test_packages, "@t3tools/mobile");
  });

  it("splits client-runtime and oxlint-plugin-t3code out of the shared Test job", () => {
    const clientRuntimePlan = planSnowCi(["packages/client-runtime/src/bots.ts"], packages, false);
    assert.strictEqual(clientRuntimePlan.outputs.test_client_runtime, true);
    assert.notInclude(clientRuntimePlan.outputs.test_packages, "@t3tools/client-runtime");

    const oxlintPlan = planSnowCi(
      ["oxlint-plugin-t3code/rules/no-dom-test-environment.ts"],
      packages,
      false,
    );
    assert.strictEqual(oxlintPlan.outputs.test_oxlint, true);
    assert.notInclude(oxlintPlan.outputs.test_packages, "@t3tools/oxlint-plugin-t3code");
  });

  it("takes fast_path for inert docs-only diffs even on full main runs and gates Rust on native/relay paths", () => {
    const docsMain = planSnowCi(["docs/operations/snow-ci.md", "README.md"], packages, true);
    assert.strictEqual(docsMain.outputs.fast_path, true);
    assert.strictEqual(docsMain.outputs.rust, false);

    const serverMain = planSnowCi(["apps/server/src/bots/BotService.ts"], packages, true);
    assert.strictEqual(serverMain.outputs.fast_path, false);
    assert.strictEqual(serverMain.outputs.rust, false);
    assert.strictEqual(serverMain.outputs.test_client_runtime, true);
    assert.strictEqual(serverMain.outputs.test_oxlint, true);

    const rustMain = planSnowCi(["native/relay-quic/src/main.rs"], packages, true);
    assert.strictEqual(rustMain.outputs.fast_path, false);
    assert.strictEqual(rustMain.outputs.rust, true);

    const emptyMain = planSnowCi([], packages, true);
    assert.strictEqual(emptyMain.outputs.fast_path, false);
    assert.strictEqual(emptyMain.outputs.rust, true);
  });
});
