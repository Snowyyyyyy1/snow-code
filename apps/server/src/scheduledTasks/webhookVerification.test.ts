// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node's HMAC is an independent oracle for the Effect implementation.
import * as NodeCrypto from "node:crypto";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { GITLAB_WEBHOOK_PRESET } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { findFailedWebhookFilter } from "./webhookFilter.ts";
import { renderWebhookPrompt, type WebhookRequest } from "./webhookTemplate.ts";
import { verifyWebhookSignature } from "./webhookVerification.ts";

const body = new TextEncoder().encode('{"action":"opened"}');
const secret = "shared-secret";
const hmac = () => NodeCrypto.createHmac("sha256", secret).update(body);
const crypto = Layer.mergeAll(PlatformNodeCrypto.layerMac, PlatformNodeCrypto.layerDigest);

describe("verifyWebhookSignature", () => {
  const github = { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" } as const;

  it.effect("rejects a tampered body, a wrong secret, a missing header and a missing prefix", () =>
    Effect.gen(function* () {
      const valid = `sha256=${hmac().digest("hex")}`;
      const tampered = new TextEncoder().encode('{"action":"closed"}');
      assert.isFalse(
        yield* verifyWebhookSignature({
          signature: github,
          secret,
          headers: { "x-hub-signature-256": valid },
          body: tampered,
        }),
      );
      assert.isFalse(
        yield* verifyWebhookSignature({
          signature: github,
          secret: "other",
          headers: { "x-hub-signature-256": valid },
          body,
        }),
      );
      assert.isFalse(
        yield* verifyWebhookSignature({ signature: github, secret, headers: {}, body }),
      );
      assert.isFalse(
        yield* verifyWebhookSignature({
          signature: github,
          secret,
          headers: { "x-hub-signature-256": hmac().digest("hex") },
          body,
        }),
      );
    }).pipe(Effect.provide(crypto)),
  );

  it.effect("accepts a hex signature with its prefix and a base64 signature without one", () =>
    Effect.gen(function* () {
      assert.isTrue(
        yield* verifyWebhookSignature({
          signature: github,
          secret,
          headers: { "x-hub-signature-256": `sha256=${hmac().digest("hex").toUpperCase()}` },
          body,
        }),
      );
      assert.isTrue(
        yield* verifyWebhookSignature({
          signature: { header: "X-Signature", encoding: "base64", prefix: "" },
          secret,
          headers: { "x-signature": hmac().digest("base64") },
          body,
        }),
      );
    }).pipe(Effect.provide(crypto)),
  );
});

describe("GitLab preset", () => {
  const request = (event: string, body: object): WebhookRequest & { body: Uint8Array } => {
    const bodyText = JSON.stringify(body);
    return {
      method: "POST",
      path: "/api/hooks/task-1/token",
      query: "",
      headers: { "content-type": "application/json", "x-gitlab-event": event },
      bodyText,
      body: new TextEncoder().encode(bodyText),
    };
  };
  const project = { path_with_namespace: "acme/app" };
  const mergeRequest = request("Merge Request Hook", {
    object_kind: "merge_request",
    project,
    object_attributes: {
      action: "open",
      title: "Fix login",
      url: "https://gitlab.example.com/acme/app/-/merge_requests/7",
    },
  });
  const issue = request("Issue Hook", {
    object_kind: "issue",
    project,
    object_attributes: {
      action: "open",
      title: "Login fails",
      url: "https://gitlab.example.com/acme/app/-/issues/3",
    },
  });
  const push = request("Push Hook", { object_kind: "push", project });

  it.effect("accepts the secret in x-gitlab-token and nothing else", () =>
    Effect.gen(function* () {
      const verify = (headers: Record<string, string>) =>
        verifyWebhookSignature({
          signature: GITLAB_WEBHOOK_PRESET.signature,
          secret,
          headers,
          body: mergeRequest.body,
        });
      assert.isTrue(yield* verify({ "x-gitlab-token": secret }));
      assert.isFalse(yield* verify({ "x-gitlab-token": "other" }));
      assert.isFalse(yield* verify({ "x-gitlab-token": hmac().digest("hex") }));
      assert.isFalse(yield* verify({}));
    }).pipe(Effect.provide(crypto)),
  );

  it("runs on merge request and issue events and summarizes them", () => {
    assert.isNull(findFailedWebhookFilter(GITLAB_WEBHOOK_PRESET.filters, mergeRequest));
    assert.isNull(findFailedWebhookFilter(GITLAB_WEBHOOK_PRESET.filters, issue));
    assert.isNotNull(findFailedWebhookFilter(GITLAB_WEBHOOK_PRESET.filters, push));
    const rendered = renderWebhookPrompt(GITLAB_WEBHOOK_PRESET.prompt, mergeRequest, "id", true);
    assert.deepEqual(rendered.missing, []);
    assert.equal(
      rendered.prompt,
      "GitLab merge_request open in acme/app: Fix login\nhttps://gitlab.example.com/acme/app/-/merge_requests/7",
    );
    assert.deepEqual(renderWebhookPrompt(GITLAB_WEBHOOK_PRESET.prompt, issue, "id").missing, []);
  });
});
