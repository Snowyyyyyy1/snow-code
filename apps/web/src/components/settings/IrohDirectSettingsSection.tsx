import {
  IrohDirectSettings,
  SECRET_REDACTED,
  type EnvironmentId,
  type IrohDirectProblem,
  type IrohDirectStatus,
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

const isValidIrohDirect = Schema.is(IrohDirectSettings);

const PROBLEMS = {
  "binary-missing": msg("This build does not include the direct connection helper."),
  "start-failed": msg("The direct connection helper stopped. Retrying…"),
} satisfies Record<IrohDirectProblem, string>;

const STATUS = {
  blocked: msg("Direct connections blocked"),
  starting: msg("Starting direct connections…"),
  online: msg("Direct connections on"),
  failed: msg("Direct connections failed"),
} satisfies Record<IrohDirectStatus["state"], string>;

export function IrohDirectSettingsSection({
  environmentId,
  saved,
  status,
  canEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly saved: IrohDirectSettings;
  readonly status: IrohDirectStatus | undefined;
  readonly canEdit: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const searchableSetting = useSearchableSetting();
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [draft, setDraft] = useState<Partial<IrohDirectSettings>>({});
  const [saving, setSaving] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const enabled = draft.enabled ?? saved.enabled;
  const relayUrl = draft.relayUrl ?? saved.relayUrl;
  const relayToken = draft.relayToken ?? "";
  const relayAddress = draft.relayAddress ?? saved.relayAddress;
  const canSubmit = canEdit && !saving && Object.keys(draft).length > 0;
  const statusLabel = status
    ? messages(STATUS[status.state])
    : saved.enabled
      ? gt`Loading direct connection status…`
      : gt`Direct connections off`;
  const statusDetail =
    status?.state === "blocked"
      ? status.blockedBy === "private-network-only"
        ? gt`This server only accepts private-network connections.`
        : gt`Your organization has disabled remote access.`
      : status?.state === "failed"
        ? messages(PROBLEMS[status.problem])
        : status?.state === "online" && !status.relayConnected
          ? gt`The relay is not connected yet. Apps that already reached this server keep working.`
          : undefined;
  const nodeId = status?.state === "online" ? status.endpoint.nodeId : undefined;

  return (
    <SettingsSection {...searchableSetting("iroh-direct")}>
      <form
        className="grid gap-4 px-4 py-4 sm:px-5"
        autoComplete="off"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!canSubmit) return;
          const patch = {
            enabled,
            relayUrl: relayUrl.trim(),
            relayAddress: relayAddress.trim(),
            ...(draft.relayToken === undefined ? {} : { relayToken: relayToken.trim() }),
          };
          if (!isValidIrohDirect({ ...saved, ...patch })) {
            setInvalid(true);
            return;
          }
          setInvalid(false);
          setSaving(true);
          const result = await update({ environmentId, input: { patch: { irohDirect: patch } } });
          setSaving(false);
          if (result._tag === "Success") setDraft({});
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`${id}-enabled`}>{gt`Enable direct connections`}</Label>
          <Switch
            id={`${id}-enabled`}
            checked={enabled}
            disabled={!canEdit || saving}
            onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
          />
        </div>
        <p className="text-sm text-muted-foreground">
          {gt`Off by default. When on, this server opens a UDP port and stays connected to your relay, so the desktop and mobile apps can reach it over a direct QUIC connection. Browsers keep their current route.`}
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-relay`}>{gt`Relay URL`}</Label>
            <Input
              id={`${id}-relay`}
              value={relayUrl}
              placeholder="https://iroh-relay.example.com"
              spellCheck={false}
              disabled={!canEdit || saving}
              onChange={(event) => setDraft({ ...draft, relayUrl: event.target.value })}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-token`}>{gt`Relay access token`}</Label>
            <Input
              id={`${id}-token`}
              type="password"
              autoComplete="new-password"
              value={relayToken}
              placeholder={saved.relayToken === SECRET_REDACTED ? gt`Token saved` : gt`Optional`}
              disabled={!canEdit || saving}
              onChange={(event) => setDraft({ ...draft, relayToken: event.target.value })}
            />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor={`${id}-address`}>{gt`Relay IP address`}</Label>
            <Input
              id={`${id}-address`}
              value={relayAddress}
              placeholder={gt`Optional, such as 203.0.113.7`}
              spellCheck={false}
              disabled={!canEdit || saving}
              onChange={(event) => setDraft({ ...draft, relayAddress: event.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              {gt`Apps use this address instead of looking up the relay's name. Set it when a proxy such as Clash or Surge answers DNS with fake IPs.`}
            </p>
          </div>
        </div>
        {invalid ? (
          <p role="alert" className="text-sm text-destructive">
            {gt`Enter the relay's HTTPS origin, a token without spaces, and an IP address if you set one.`}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm text-muted-foreground" role="status">
            <div>{statusLabel}</div>
            {statusDetail ? <div>{statusDetail}</div> : null}
          </div>
          <Button type="submit" size="sm" disabled={!canSubmit}>
            {saving ? gt`Saving…` : gt`Save`}
          </Button>
        </div>
        {nodeId ? (
          <div className="grid gap-1 text-xs text-muted-foreground">
            <span>{gt`Node ID`}</span>
            <code className="select-all break-all font-mono text-foreground">{nodeId}</code>
          </div>
        ) : null}
      </form>
    </SettingsSection>
  );
}
