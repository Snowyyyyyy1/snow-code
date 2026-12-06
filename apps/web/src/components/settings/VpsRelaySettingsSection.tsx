import {
  SECRET_REDACTED,
  VpsRelaySettings,
  type EnvironmentId,
  type VpsRelayProblem,
  type VpsRelayStatus,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const isValidRelay = Schema.is(VpsRelaySettings);

const PROBLEMS = {
  "missing-secret": msg("Enter a valid relay secret."),
  "host-key": msg("The server could not load its relay host key."),
  unauthorized: msg("The relay rejected the secret."),
  unreachable: msg("The relay could not be reached."),
  certificate: msg("The relay endpoint's TLS certificate could not be verified."),
  protocol: msg("The relay returned an unexpected response."),
} satisfies Record<VpsRelayProblem, string>;

const STATUS = {
  blocked: msg("Relay blocked"),
  connecting: msg("Connecting to relay…"),
  connected: msg("Relay connected"),
  failed: msg("Relay setup failed"),
} satisfies Record<VpsRelayStatus["state"], string>;

export function VpsRelaySettingsSection({
  environmentId,
  saved,
  status,
  canEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly saved: VpsRelaySettings;
  readonly status: VpsRelayStatus | undefined;
  readonly canEdit: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const searchableSetting = useSearchableSetting();
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [draft, setDraft] = useState<Partial<VpsRelaySettings>>({});
  const [saving, setSaving] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const enabled = draft.enabled ?? saved.enabled;
  const lanDirect = draft.lanDirect ?? saved.lanDirect;
  const endpoint = draft.endpoint ?? saved.endpoint;
  const hostName = draft.hostName ?? saved.hostName;
  const secret = draft.secret ?? "";
  const canSubmit = canEdit && !saving && Object.keys(draft).length > 0;
  const statusLabel = status
    ? messages(STATUS[status.state])
    : saved.enabled
      ? gt`Loading relay status…`
      : gt`Relay off`;
  const statusProblem =
    status?.state === "blocked"
      ? status.blockedBy === "private-network-only"
        ? gt`This server only accepts private-network connections.`
        : gt`Your organization has disabled remote access.`
      : status?.problem
        ? messages(PROBLEMS[status.problem])
        : undefined;
  const pin = status && "endpoint" in status ? status.endpoint.hostKeyPin : undefined;

  return (
    <SettingsSection {...searchableSetting("vps-relay")}>
      <form
        className="grid gap-4 px-4 py-4 sm:px-5"
        autoComplete="off"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!canSubmit) return;
          const patch = {
            enabled,
            endpoint: endpoint.trim(),
            hostName: hostName.trim().toLowerCase(),
            ...(draft.secret === undefined ? {} : { secret: secret.trim() }),
            ...(draft.lanDirect === undefined ? {} : { lanDirect }),
          };
          if (!isValidRelay({ ...saved, ...patch })) {
            setInvalid(true);
            return;
          }
          setInvalid(false);
          setSaving(true);
          const result = await update({ environmentId, input: { patch: { vpsRelay: patch } } });
          setSaving(false);
          if (result._tag === "Success") setDraft({});
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`${id}-enabled`}>{gt`Enable VPS relay`}</Label>
          <Switch
            id={`${id}-enabled`}
            checked={enabled}
            disabled={!canEdit || saving}
            onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
          />
        </div>
        <div className="flex items-start justify-between gap-2">
          <div className="grid gap-0.5">
            <Label htmlFor={`${id}-lan-direct`}>{gt`Allow LAN direct (pinned HTTPS)`}</Label>
            <p className="text-xs text-muted-foreground">
              {gt`Opens a port on your local network that presents this host key, so paired apps on the same network skip the relay. Works while the relay is on. Browsers keep using the relay.`}
            </p>
          </div>
          <Switch
            id={`${id}-lan-direct`}
            checked={lanDirect}
            disabled={!canEdit || saving}
            onCheckedChange={(checked) => setDraft({ ...draft, lanDirect: checked })}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-endpoint`}>{gt`Relay endpoint URL`}</Label>
            <Input
              id={`${id}-endpoint`}
              value={endpoint}
              placeholder="https://relay.example.com"
              spellCheck={false}
              disabled={!canEdit || saving}
              onChange={(event) => setDraft({ ...draft, endpoint: event.target.value })}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-host`}>{gt`Relay host name (SNI)`}</Label>
            <Input
              id={`${id}-host`}
              value={hostName}
              placeholder="mini.example.com"
              spellCheck={false}
              disabled={!canEdit || saving}
              onChange={(event) => setDraft({ ...draft, hostName: event.target.value })}
            />
          </div>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-secret`}>{gt`Relay secret`}</Label>
          <Input
            id={`${id}-secret`}
            type="password"
            autoComplete="new-password"
            value={secret}
            placeholder={saved.secret === SECRET_REDACTED ? gt`Secret saved` : undefined}
            disabled={!canEdit || saving}
            onChange={(event) => setDraft({ ...draft, secret: event.target.value })}
          />
        </div>
        {invalid ? (
          <p role="alert" className="text-sm text-destructive">
            {gt`Enter an HTTPS origin, a different DNS host name, and a valid relay secret.`}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm text-muted-foreground" role="status">
            <div>
              {statusLabel}
              {status?.state === "connected"
                ? status.transport === "mux"
                  ? gt` · Relay links: ${{ count: status.poolSize }}`
                  : gt` · Idle streams: ${{ count: status.poolSize }}`
                : null}
              {status?.state === "connected"
                ? status.quic
                  ? gt` · Using QUIC`
                  : gt` · TCP`
                : null}
            </div>
            {statusProblem ? <div>{statusProblem}</div> : null}
            {status && "lan" in status && status.lan ? (
              <div>
                {status.lan.state === "listening"
                  ? gt`LAN direct listening on port ${{ port: status.lan.port }}`
                  : gt`LAN direct could not open a port. Check the server log.`}
              </div>
            ) : null}
          </div>
          <Button type="submit" size="sm" disabled={!canSubmit}>
            {saving ? gt`Saving…` : gt`Save`}
          </Button>
        </div>
        {pin ? (
          <div className="grid gap-1 text-xs text-muted-foreground">
            <span>{gt`Host key pin`}</span>
            <code className="select-all break-all font-mono text-foreground">{pin}</code>
            <span>{messages(msg("Pair in the app with a host key pin"))}</span>
          </div>
        ) : null}
      </form>
    </SettingsSection>
  );
}
