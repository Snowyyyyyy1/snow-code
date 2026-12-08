import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerTransport from "./PeerTransport.ts";

export class PeerUploadError extends Schema.TaggedError<PeerUploadError>()("PeerUploadError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Puts bytes on a linked environment as a pending upload of the caller, through its signed
 * upload route. Returns the attachment id a later call there names to claim it.
 */
export const uploadToPeer = Effect.fn("PeerUpload.upload")(function* (input: {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}) {
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const prepared = yield* forwarding
    .call(input.scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, input.environmentId, {
      upload: {
        type: "file",
        name: input.name,
        mimeType: input.mimeType,
        sizeBytes: input.bytes.byteLength,
      },
    })
    .pipe(Effect.mapError((cause) => new PeerUploadError({ message: cause.message, cause })));
  const resolved = yield* links
    .resolve(input.environmentId)
    .pipe(Effect.mapError((cause) => new PeerUploadError({ message: cause.message, cause })));
  const client = yield* PeerTransport.httpClientFor(
    httpClient,
    resolved.url,
    resolved.hostKeyPin,
    resolved.e2ee,
  );
  const response = yield* client
    .execute(
      HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
        HttpClientRequest.setBody(HttpBody.uint8Array(input.bytes, input.mimeType)),
      ),
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new PeerUploadError({
            message: PeerTransport.isPinMismatch(error)
              ? PeerTransport.pinFailure(resolved.url).message
              : "The linked environment stopped answering mid-upload.",
          }),
      ),
    );
  if (response.status !== 204) {
    // The route answers a refusal with its reason as text.
    const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
    return yield* new PeerUploadError({
      message: `The linked environment refused the upload (HTTP ${response.status})${
        detail === "" ? "." : `: ${detail.slice(0, 300)}`
      }`,
    });
  }
  return prepared.attachmentId;
});
