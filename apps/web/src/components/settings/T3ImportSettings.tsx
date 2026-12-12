import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  T3_IMPORT_SOURCE_APP_NAME,
  type T3ImportStatus,
} from "@t3tools/contracts";
import { otherAppName } from "@t3tools/shared/productNameSubstitution";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { m } from "~/i18n/messages";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

// The upstream name is a value: product-name substitution rewrites only source text.
// Names the other app, so the product-name substitution keeps "T3 Code" here. <Var> takes plain text.
const app = otherAppName(T3_IMPORT_SOURCE_APP_NAME);

const statusesAtom = environmentAtomList("web-t3-import-statuses", (environmentId) =>
  serverEnvironment.t3ImportStatus({ environmentId, input: {} }),
);
const permissionsAtom = environmentAtomList(
  "web-t3-import-permissions",
  serverEnvironment.requestT3Import.permissionAtom,
);

/** Offers each machine that has T3 Code's data, or imported it, to copy it into Snow Code. */
export function T3ImportSettings({
  environments,
}: {
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>;
}) {
  const gt = useGT();
  const environmentIds = environments.map((environment) => environment.environmentId);
  const statuses = useAtomValue(statusesAtom(environmentIdsKey(environmentIds)));
  const permissions = useAtomValue(permissionsAtom(environmentIdsKey(environmentIds)));
  const rows = environments.flatMap((environment, index) => {
    const result = statuses[index];
    if (result?._tag !== "Success" || permissions[index] !== true) return [];
    const status = result.value;
    return status.sourceFound || status.lastResult !== undefined
      ? [{ ...environment, status }]
      : [];
  });
  if (rows.length === 0) return null;
  return (
    <SettingsSection id="storage-t3-import" title={gt`Import from ${{ app }}`}>
      {rows.map((row) => (
        <T3ImportRow key={row.environmentId} {...row} />
      ))}
    </SettingsSection>
  );
}

function T3ImportRow({
  environmentId,
  label,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: T3ImportStatus;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const requestImport = useAtomCommand(serverEnvironment.requestT3Import);
  const refreshStatus = useAtomRefresh(
    serverEnvironment.t3ImportStatus({ environmentId, input: {} }),
  );
  const [confirming, setConfirming] = useState(false);
  const lastResult = status.lastResult;
  // A request counts as waiting only until the status it was made from changes.
  const statusKey = `${status.pending}:${lastResult?.finishedAt ?? ""}`;
  const [requestedAt, setRequestedAt] = useState<string | null>(null);
  const waiting = status.pending || requestedAt === statusKey;
  const finishedAt =
    lastResult === undefined
      ? ""
      : formatDateTimeTimestamp(new Date(lastResult.finishedAt).toISOString(), timestampFormat);

  const blocked =
    status.blockedReason === undefined
      ? undefined
      : gt`Can't import: ${{ reason: status.blockedReason }}`;
  const outcome =
    lastResult?.failure !== undefined
      ? gt`The last import failed: ${{ reason: lastResult.failure }}`
      : lastResult !== undefined && lastResult.backupDir !== undefined
        ? gt`Imported ${{ when: finishedAt }}. The data it replaced is in ${{ folder: lastResult.backupDir }}.`
        : lastResult !== undefined
          ? gt`Imported ${{ when: finishedAt }}.`
          : undefined;
  const paused = lastResult?.failure === undefined ? lastResult?.paused : undefined;
  const pausedTasks = (paused?.scheduledTasks ?? 0) > 0;
  const pausedNote =
    pausedTasks && paused?.restartContinuation === true
      ? gt`Scheduled tasks from ${{ app }} are paused and Continue threads after restarts is off, so nothing runs on its own. You can turn them back on in Settings.`
      : pausedTasks
        ? gt`Scheduled tasks from ${{ app }} are paused, so they don't run on their own. You can resume them in Settings.`
        : paused?.restartContinuation === true
          ? gt`Continue threads after restarts is off, so threads from ${{ app }} don't resume on their own. You can turn it back on in Settings.`
          : undefined;
  const autoResumeNote =
    paused?.autoResumeOnLimit === true
      ? gt`Resume after usage limits is off, so threads from ${{ app }} don't resume on their own when a limit resets. You can turn it back on in Settings.`
      : undefined;
  const description = status.pending
    ? status.canRestart
      ? gt`Snow Code is restarting to import the data.`
      : gt`The import runs the next time Snow Code starts. Restart Snow Code on ${{ environment: label }}.`
    : blocked !== undefined || outcome !== undefined
      ? [blocked, outcome, pausedNote, autoResumeNote]
          .filter((line) => line !== undefined)
          .join(" ")
      : gt`Copy threads, projects, settings, and attachments from ${{ folder: status.sourceDir }}. ${{ app }} and its data are not changed.`;

  const start = async () => {
    setConfirming(false);
    setRequestedAt(statusKey);
    const result = await requestImport({ environmentId, input: {} });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Importing from ${{ app }} on ${{ environment: label }}`,
        description: result.value.restarting
          ? gt`Snow Code there restarts and imports the data. This can take a few minutes.`
          : gt`Restart Snow Code on ${{ environment: label }} to import the data.`,
      });
      if (!result.value.restarting) setRequestedAt(null);
      refreshStatus();
      return;
    }
    setRequestedAt(null);
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not import from ${{ app }} on ${{ environment: label }}`,
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`An error occurred.`,
    });
  };

  return (
    <SettingsRow
      title={label}
      description={description}
      control={
        <>
          <Button
            variant="outline"
            size="xs"
            disabled={waiting || blocked !== undefined || !status.sourceFound}
            onClick={() => setConfirming(true)}
          >
            {waiting && status.canRestart ? gt`Importing…` : gt`Import…`}
          </Button>
          <AlertDialog open={confirming} onOpenChange={setConfirming}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>
                    Import from <Var>{String(app)}</Var> on <Var>{label}</Var>?
                  </T>
                </AlertDialogTitle>
                <AlertDialogDescription render={<div />} className="flex flex-col gap-2">
                  <p>
                    {status.canRestart ? (
                      <T>
                        Snow Code restarts, then copies threads, projects, settings, and attachments
                        from <Var>{String(app)}</Var>. Snow Code's current data is moved to a backup
                        folder first, and <Var>{String(app)}</Var> is not changed. Paired devices
                        need to pair again. Running agents stop when Snow Code restarts.
                      </T>
                    ) : (
                      <T>
                        The next time Snow Code starts, it copies threads, projects, settings, and
                        attachments from <Var>{String(app)}</Var>. Snow Code's current data is moved
                        to a backup folder first, and <Var>{String(app)}</Var> is not changed.
                        Paired devices need to pair again.
                      </T>
                    )}
                  </p>
                  <p>
                    <T>
                      Quit <Var>{String(app)}</Var> before importing. A thread you continue in Snow
                      Code continues the same Claude or Codex session it used in{" "}
                      <Var>{String(app)}</Var>, so don't continue the same thread in both apps at
                      the same time.
                    </T>
                  </p>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button onClick={() => void start()}>
                  {status.canRestart ? <T>Restart and import</T> : <T>Import at next start</T>}
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </>
      }
    />
  );
}
