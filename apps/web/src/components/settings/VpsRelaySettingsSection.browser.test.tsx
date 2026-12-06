import { EnvironmentId, HostKeyPin, SECRET_REDACTED } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { VpsRelaySettingsSection } from "./VpsRelaySettingsSection";

const update = vi.hoisted(() => vi.fn());
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: () => update,
}));

const environmentId = EnvironmentId.make("relay-test");
const saved = {
  enabled: true,
  endpoint: "https://relay.example.com",
  hostName: "mini.example.com",
  secret: SECRET_REDACTED,
  lanDirect: false,
};

it("shows the live pool and key pin and keeps the stored secret on save", async () => {
  update.mockResolvedValue({ _tag: "Success", value: undefined });
  const hostKeyPin = HostKeyPin.make("sha256/" + "a".repeat(43));
  await using screen = await render(
    <VpsRelaySettingsSection
      environmentId={environmentId}
      saved={saved}
      status={{
        state: "connected",
        poolSize: 6,
        endpoint: { httpBaseUrl: "https://mini.example.com/", hostKeyPin },
      }}
      canEdit
    />,
  );
  await expect.element(screen.getByText(hostKeyPin)).toBeVisible();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Relay connected · Idle streams: 6 · TCP");
  await expect.element(screen.getByLabelText("Relay secret")).toHaveValue("");
  await screen.getByLabelText("Relay host name (SNI)").fill("STUDIO.example.com");
  await screen.getByRole("button", { name: "Save" }).click();
  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        patch: {
          vpsRelay: {
            enabled: true,
            endpoint: "https://relay.example.com",
            hostName: "studio.example.com",
          },
        },
      },
    }),
  );
});

it("shows the reason a private-network server blocks the relay", async () => {
  await using screen = await render(
    <VpsRelaySettingsSection
      environmentId={environmentId}
      saved={saved}
      status={{ state: "blocked", blockedBy: "private-network-only" }}
      canEdit={false}
    />,
  );
  await expect
    .element(screen.getByText("This server only accepts private-network connections."))
    .toBeVisible();
  await expect.element(screen.getByRole("switch", { name: "Enable VPS relay" })).toBeDisabled();
});

it("turns LAN direct off again once it was allowed", async () => {
  update.mockReset();
  update.mockResolvedValue({ _tag: "Success", value: undefined });
  await using screen = await render(
    <VpsRelaySettingsSection
      environmentId={environmentId}
      saved={{ ...saved, lanDirect: true }}
      status={undefined}
      canEdit
    />,
  );
  const lanDirect = screen.getByRole("switch", { name: "Allow LAN direct (pinned HTTPS)" });
  await expect.element(lanDirect).toBeChecked();
  await lanDirect.click();
  await screen.getByRole("button", { name: "Save" }).click();
  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        patch: {
          vpsRelay: {
            enabled: true,
            endpoint: "https://relay.example.com",
            hostName: "mini.example.com",
            lanDirect: false,
          },
        },
      },
    }),
  );
});

it.each([
  [{ state: "listening", port: 3774 }, "LAN direct listening on port 3774"],
  [{ state: "failed" }, "LAN direct could not open a port. Check the server log."],
] as const)("shows whether the LAN direct port is open", async (lan, text) => {
  await using screen = await render(
    <VpsRelaySettingsSection
      environmentId={environmentId}
      saved={{ ...saved, lanDirect: true }}
      status={{
        state: "connecting",
        endpoint: {
          httpBaseUrl: "https://mini.example.com/",
          hostKeyPin: HostKeyPin.make("sha256/" + "a".repeat(43)),
        },
        lan,
      }}
      canEdit
    />,
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent(`Connecting to relay…${text}`);
});

it("says when clients reach the host over QUIC", async () => {
  const hostKeyPin = HostKeyPin.make("sha256/" + "b".repeat(43));
  await using screen = await render(
    <VpsRelaySettingsSection
      environmentId={environmentId}
      saved={saved}
      status={{
        state: "connected",
        poolSize: 6,
        transport: "mux",
        quic: true,
        endpoint: { httpBaseUrl: "https://mini.example.com/", hostKeyPin },
      }}
      canEdit
    />,
  );
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Relay connected · Relay links: 6 · Using QUIC");
});

it("says TCP while the host has no QUIC connection", async () => {
  const hostKeyPin = HostKeyPin.make("sha256/" + "c".repeat(43));
  await using screen = await render(
    <VpsRelaySettingsSection
      environmentId={environmentId}
      saved={saved}
      status={{
        state: "connected",
        poolSize: 2,
        transport: "mux",
        endpoint: { httpBaseUrl: "https://mini.example.com/", hostKeyPin },
      }}
      canEdit
    />,
  );
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Relay connected · Relay links: 2 · TCP");
});
