import { BotMoveError, type ProviderInstanceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { BOT_BUNDLE_EXTENSION, BotArrivalFailure, BotMovePeer } from "../bots/BotMove.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { BotsToolkit } from "../mcp/toolkits/bots/tools.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { uploadToPeer } from "./PeerUpload.ts";

// An environment from before bot moves answers that it has no such tool.
const OLDER_PEER = /unknown tool|tool.*not found/i;

/** A bot's move over a peer link: the bundle goes up as an upload, then `t3_bot_import` takes it. */
export const layer = Layer.effect(
  BotMovePeer,
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const httpClient = yield* HttpClient.HttpClient;
    const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
      Effect.flatMap((environment) => environment.getEnvironmentId),
    );

    /** The bot's main thread acts there for this move, as a handed-off thread's agent does. */
    const scopeFor = (via: string): McpInvocationContext.McpThreadInvocationScope => ({
      environmentId: hereId,
      requestNamespace: `bot-move:${via}`,
      thread: {
        threadId: via as never,
        providerSessionId: `bot-move:${via}`,
        providerInstanceId: "bot-move" as ProviderInstanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    });

    const reach: BotMovePeer["Service"]["reach"] = Effect.fn("BotMovePeer.reach")(
      function* (environmentId) {
        const noLink = (message: string) => new BotMoveError({ reason: "no_link", message });
        const link = yield* links.get(environmentId).pipe(
          Effect.mapError((error) => noLink(error.message)),
          Effect.map(Option.getOrUndefined),
        );
        if (link === undefined) {
          return yield* noLink(
            "This computer has no link to that one. Link it in Settings → Connections first.",
          );
        }
        if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
          return yield* noLink(`The link to ${link.label} expired. Link it again first.`);
        }
        if (link.access === "read-only") {
          return yield* noLink(
            `${link.label} was linked read-only, so it cannot take a bot. Link it with more access.`,
          );
        }
        return link.label;
      },
    );

    const send: BotMovePeer["Service"]["send"] = Effect.fn("BotMovePeer.send")(function* (input) {
      const scope = scopeFor(input.via);
      const { sha256, ...arrival } = input.arrival;
      const attachmentId = yield* uploadToPeer({
        scope,
        environmentId: input.environmentId,
        name: `${arrival.bot.id}.${BOT_BUNDLE_EXTENSION}`,
        mimeType: "application/octet-stream",
        bytes: input.bundle,
      }).pipe(
        Effect.provideService(PeerForwarding.PeerForwarding, forwarding),
        Effect.provideService(PeerLinks.PeerLinks, links),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        // Nothing was imported without its upload, so the bot stays here.
        Effect.mapError(
          (error) =>
            new BotArrivalFailure({ uncertain: false, reason: "offline", message: error.message }),
        ),
      );
      return yield* forwarding
        .call(scope, BotsToolkit.tools.t3_bot_import, input.environmentId, {
          ...arrival,
          bundle: { attachmentId, sha256 },
        })
        .pipe(
          Effect.mapError((failure) => {
            // As with a thread's move: only an orchestration error may have landed.
            if (failure.code === "orchestration_error") {
              return new BotArrivalFailure({
                uncertain: true,
                reason: "offline",
                message: failure.message,
              });
            }
            return OLDER_PEER.test(failure.message)
              ? new BotArrivalFailure({
                  uncertain: false,
                  reason: "outdated",
                  message:
                    "That computer runs an older Snow Code that cannot take a bot. Update it first.",
                })
              : new BotArrivalFailure({
                  uncertain: false,
                  reason: "failed",
                  message: failure.message,
                });
          }),
        );
    });

    return BotMovePeer.of({ here: Effect.succeed(hereId), reach, send });
  }),
);
