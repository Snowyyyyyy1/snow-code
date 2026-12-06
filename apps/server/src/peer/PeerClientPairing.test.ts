// @effect-diagnostics nodeBuiltinImport:off -- Local TLS proxy tests pinned peer client pairing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCryptoPlatform from "@effect/platform-node/NodeCrypto";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  type AuthMcpClientAccess,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRelayConfigureScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  type ExecutionEnvironmentDescriptor,
  HostKeyPin,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";
import { Toolkit } from "effect/ai";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  type ServedPeer,
  servePeer,
} from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkClientPairing: true,
  linkPairingForLink: true,
});
const NoTools = Toolkit.make();

const serveBox = (descriptor: ExecutionEnvironmentDescriptor = box) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
  );

/** The laptop: its links, its own clients, and what answers a client asking to pair with a link. */
const makeLaptopWithPin = (pin?: HostKeyPin, resolvedUrl?: string) =>
  Effect.gen(function* () {
    const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
    const authContext = yield* Layer.build(layerEnvironmentAuth("t3-peer-link-here-auth-"));
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const links = Context.get(linking, PeerLinks.PeerLinks);
    const pairing = yield* PeerClientPairing.layer.pipe(
      Layer.provide(
        Layer.succeed(
          PeerLinks.PeerLinks,
          pin === undefined
            ? links
            : {
                ...links,
                resolve: (id) =>
                  links.resolve(id).pipe(
                    Effect.map((peer) => ({
                      ...peer,
                      ...(resolvedUrl === undefined ? {} : { url: resolvedUrl }),
                      hostKeyPin: pin,
                    })),
                  ),
              },
        ),
      ),
      Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      Layer.provide(FetchHttpClient.layer),
      Layer.build,
    );
    return {
      links,
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      pairing: Context.get(pairing, PeerClientPairing.PeerClientPairing),
      /** A client paired with the laptop, such as a phone. */
      client: (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
        auth.issueSession({ scopes, label: "Phone" }),
    };
  });

const makeLaptop = makeLaptopWithPin();

const metadata = { deviceType: "mobile" as const };

/** Asks the box's route directly, as anything holding `bearer` could, and answers its status. */
const askBox = (b: ServedPeer, bearer: string | undefined, headers: Record<string, string> = {}) =>
  HttpClient.execute(
    HttpClientRequest.post(`${b.url}/api/peer-link/client-pairing`).pipe(
      HttpClientRequest.setHeaders({
        ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        ...headers,
      }),
      HttpClientRequest.setBody(
        HttpBody.text(
          JSON.stringify({ scopes: AuthStandardClientScopes, clientLabel: "Phone" }),
          "application/json",
        ),
      ),
    ),
  ).pipe(
    Effect.map((response) => response.status),
    Effect.provide(FetchHttpClient.layer),
  );

const linkTokenOf = (a: Effect.Success<typeof makeLaptop>) =>
  a.links.resolve(box.environmentId).pipe(Effect.map((resolved) => resolved.token));

it.effect(
  "a full-access link gets a client one pairing, with no more than the client holds here",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "full-access");
        // Holds less than a pairing code grants, and one scope no pairing code grants.
        const held = [
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthAccessWriteScope,
          AuthRelayConfigureScope,
        ];
        const phone = yield* a.client(held);

        const result = yield* a.pairing.request({ environmentId: box.environmentId }, phone);
        if (result.type !== "credential") return yield* Effect.die(result);
        expect(result).toMatchObject({
          environmentId: box.environmentId,
          label: "Box",
          urls: [b.url],
        });
        // The box's Connections says where the pairing came from, and can revoke it.
        expect(yield* b.auth.listPairingLinks()).toMatchObject([{ label: "Phone · via Laptop" }]);

        const session = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
          result.credential,
          undefined,
          metadata,
        );
        expect(new Set(session.scope.split(" "))).toEqual(
          new Set([
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthAccessWriteScope,
          ]),
        );
        expect(session.scope).not.toContain(AuthTerminalOperateScope);
        const again = yield* b.auth
          .exchangeBootstrapCredentialForAccessToken(result.credential, undefined, metadata)
          .pipe(Effect.flip);
        expect(again._tag).toBe("ServerAuthInvalidCredentialError");

        // One the client never redeems is gone within minutes.
        const unused = yield* a.pairing.request({ environmentId: box.environmentId }, phone);
        if (unused.type !== "credential") return yield* Effect.die(unused);
        yield* TestClock.adjust("3 minutes");
        const late = yield* b.auth
          .exchangeBootstrapCredentialForAccessToken(unused.credential, undefined, metadata)
          .pipe(Effect.flip);
        expect(late._tag).toBe("ServerAuthInvalidCredentialError");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not mint a credential for a pinned peer without recipient pin support", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptopWithPin(HostKeyPin.make(`sha256/${"A".repeat(43)}`));
      yield* linkTo(a.links, b, "full-access");
      const phone = yield* a.client(AuthStandardClientScopes);

      expect(yield* a.pairing.request({ environmentId: box.environmentId }, phone)).toMatchObject({
        type: "unsupported",
        reason: "version",
      });
      expect(
        yield* a.pairing.requestForLink(
          { environmentId: box.environmentId, access: "auto" },
          phone,
        ),
      ).toMatchObject({
        type: "unsupported",
        reason: "version",
      });
      expect(yield* b.auth.listPairingLinks()).toEqual([]);
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("mints a credential with hostKeyPin when the client accepts host-key pinning", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const key = NodeFS.readFileSync(new URL("./fixtures/pinned-host-key.pem", import.meta.url));
      const cert = NodeFS.readFileSync(new URL("./fixtures/pinned-host-cert.pem", import.meta.url));
      const pin = hostKeyPinFromSpkiDer(
        new NodeCrypto.X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }),
      );
      const upstream = new URL(b.url);
      const proxy = yield* Effect.acquireDisposable(
        Effect.promise(async () => {
          const server = NodeHttps.createServer({ key, cert }, (req, res) => {
            const forwarded = NodeHttp.request(
              {
                hostname: upstream.hostname,
                port: upstream.port,
                path: req.url,
                method: req.method,
                headers: req.headers,
              },
              (upstreamRes) => {
                res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
                upstreamRes.pipe(res);
              },
            );
            req.pipe(forwarded);
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (address === null || typeof address === "string") {
            throw new Error("Expected TCP address");
          }
          return {
            origin: `https://127.0.0.1:${address.port}`,
            [Symbol.asyncDispose]: () =>
              new Promise<void>((resolve) => server.close(() => resolve())),
          };
        }),
      );

      const a = yield* makeLaptopWithPin(pin, proxy.origin);
      yield* linkTo(a.links, b, "full-access");
      const phone = yield* a.client(AuthStandardClientScopes);

      const result = yield* a.pairing.request(
        { environmentId: box.environmentId, acceptsHostKeyPin: true },
        phone,
      );
      if (result.type !== "credential") return yield* Effect.die(result);
      expect(result).toMatchObject({
        type: "credential",
        environmentId: box.environmentId,
        label: "Box",
        hostKeyPin: pin,
      });
      expect(result.urls[0]).toBe(proxy.origin);
      expect(yield* b.auth.listPairingLinks()).toMatchObject([{ label: "Phone · via Laptop" }]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["auto"] as const)(
  "a %s link cannot pair a client, even when the linking environment is bypassed",
  (access: AuthMcpClientAccess) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, access);
        const phone = yield* a.client(AuthStandardClientScopes);

        expect(yield* a.pairing.request({ environmentId: box.environmentId }, phone)).toEqual({
          type: "unsupported",
          reason: "link_access",
          environmentId: box.environmentId,
          label: "Box",
          urls: [b.url],
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        expect(yield* askBox(b, yield* linkTokenOf(a))).toBe(403);
        expect(yield* b.auth.listPairingLinks()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("only a full-access link's own session reaches the box's pairing route", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const linkToken = yield* linkTokenOf(a);

      // An outside agent approved at full access is not a link.
      const agent = yield* b.auth.issueMcpClientSession({
        label: "Outside agent",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      expect(yield* askBox(b, agent.token)).toBe(403);

      // An agent's thread credential, which a link-started agent holds too, is not a session.
      const registry = yield* McpSessionRegistry.layer.pipe(
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(box.environmentId),
            getDescriptor: Effect.succeed(box),
          }),
        ),
        Layer.provide(NodeCryptoPlatform.layer),
        Layer.build,
      );
      const thread = yield* Context.get(registry, McpSessionRegistry.McpSessionRegistry).issue({
        threadId: ThreadId.make("thread:box-link-started"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      expect(yield* askBox(b, thread.config.authorizationHeader.slice("Bearer ".length))).toBe(401);

      // The box's own administrator client pairs devices from Connections, not from here.
      const owner = yield* b.auth.issueSession({ scopes: AuthStandardClientScopes });
      expect(yield* askBox(b, owner.token)).toBe(401);
      expect(yield* askBox(b, undefined)).toBe(401);
      // A page in a browser never holds a link's token.
      expect(yield* askBox(b, linkToken, { origin: "https://example.com" })).toBe(403);
      expect(yield* b.auth.listPairingLinks()).toEqual([]);

      expect(yield* askBox(b, linkToken)).toBe(200);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("pairs no client while Linked environments is off on either side", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const phone = yield* a.client(AuthStandardClientScopes);
      const linkToken = yield* linkTokenOf(a);

      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* askBox(b, linkToken)).toBe(403);
      expect(yield* a.pairing.request({ environmentId: box.environmentId }, phone)).toMatchObject({
        type: "unsupported",
        reason: "refused",
      });
      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });

      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      const off = yield* a.pairing
        .request({ environmentId: box.environmentId }, phone)
        .pipe(Effect.flip);
      expect(off.reason).toBe("disabled");
      expect(yield* b.auth.listPairingLinks()).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked environment from before link pairing is never asked for one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(
        descriptorOf("environment-box", "Box", { linkClientPairing: true }),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const phone = yield* a.client([AuthAccessWriteScope]);

      // It would read the request as a client's and hand back a client pairing.
      expect(
        yield* a.pairing.requestForLink(
          { environmentId: box.environmentId, access: "auto" },
          phone,
        ),
      ).toMatchObject({ type: "unsupported", reason: "version" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
