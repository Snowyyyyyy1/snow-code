import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { threadLinkFor } from "../mcp/McpInvocationContext.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as McpOAuth from "./McpOAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const environmentId = EnvironmentId.make("environment-thread-links");

const layer = McpOAuth.layerMcpClientAuthenticator.pipe(
  Layer.provideMerge(EnvironmentAuth.layer),
  Layer.provideMerge(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-thread-links-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("links outside MCP clients to threads on the server they reached, not app.t3.codes", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const authenticator = yield* McpHttpServer.McpClientAuthenticator;
    const session = yield* auth.issueMcpClientSession({
      label: "Outside agent",
      access: "read-only",
      peerLink: false,
      client: { deviceType: "bot" },
    });
    const scope = yield* authenticator.authenticate(
      HttpServerRequest.fromWeb(
        new Request("http://box.example.ts.net:3773/mcp", {
          headers: {
            host: "box.example.ts.net:3773",
            authorization: `Bearer ${session.token}`,
          },
        }),
      ),
    );

    expect(scope?.client?.hostedAppUrl).toBe("http://box.example.ts.net:3773");
    expect(threadLinkFor(scope!, ThreadId.make("thread-1"))).toBe(
      `http://box.example.ts.net:3773/threads/${environmentId}/thread-1`,
    );
  }).pipe(Effect.provide(layer)),
);
