import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotId, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { failureMessage } from "./botsSettings.logic";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type ImportSource = "cindy" | "nowledge";

/** Copies persona, rules and memories from another tool into an existing bot, never overwriting. */
export function BotImportSection({
  environmentId,
  bots,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly canWrite: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const [source, setSource] = useState<ImportSource | null>(null);
  return (
    <SettingsSection {...setting("bot-import")} variant="plain">
      <SettingsRow
        title={gt`Import Cindy teammate folder`}
        description={gt`Persona and rules fill only empty fields. Memories are added; digests and skills are skipped.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!canWrite}
            onClick={() => setSource("cindy")}
          >
            <DownloadIcon />
            <T>Import</T>
          </Button>
        }
      />
      <SettingsRow
        title={gt`Import Nowledge Mem export`}
        description={gt`A JSON file of memories. The most important ones come first, up to the bot's memory limit.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!canWrite}
            onClick={() => setSource("nowledge")}
          >
            <DownloadIcon />
            <T>Import</T>
          </Button>
        }
      />
      {source !== null ? (
        <BotImportDialog
          environmentId={environmentId}
          source={source}
          bots={bots}
          onClose={() => setSource(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

function BotImportDialog({
  environmentId,
  source,
  bots,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly source: ImportSource;
  readonly bots: ReadonlyArray<Bot>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const importBot = useAtomCommand(
    source === "cindy" ? serverEnvironment.importCindyBot : serverEnvironment.importNowledgeBot,
    { label: `bot import ${source}` },
  );
  const [botId, setBotId] = useState<BotId | null>(bots[0]?.id ?? null);
  const [path, setPath] = useState("");
  const [importing, setImporting] = useState(false);
  const target = bots.find((bot) => bot.id === botId) ?? null;
  const ready = target !== null && path.trim().length > 0;
  const submit = async () => {
    if (!ready || importing) return;
    setImporting(true);
    const result = await importBot({
      environmentId,
      input: { botId: target.id, path: path.trim() },
    });
    setImporting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not import`,
            description: failureMessage(result),
          }),
        );
      }
      return;
    }
    const { imported, skipped } = result.value;
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Imported ${{ imported: imported.length }} into ${{ name: target.displayName }}`,
        description:
          skipped.length === 0
            ? gt`Nothing was skipped.`
            : `${gt`Skipped ${{ skipped: skipped.length }}:`} ${skipped
                .map((entry) => `${entry.source} (${entry.reason})`)
                .join("; ")}`,
      }),
    );
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !importing) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {source === "cindy" ? (
              <T>Import Cindy teammate folder</T>
            ) : (
              <T>Import Nowledge Mem export</T>
            )}
          </DialogTitle>
          <DialogDescription>
            <T>The server reads the path, so give its absolute path on the server's machine.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            className="space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="bot-import-target">
                <T>Into bot</T>
              </Label>
              <Select value={botId} onValueChange={(next) => setBotId(next as BotId)}>
                <SelectTrigger size="sm" id="bot-import-target">
                  <SelectValue>{target?.displayName ?? gt`Pick a bot`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {bots.map((bot) => (
                    <SelectItem key={bot.id} value={bot.id}>
                      {bot.displayName}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bot-import-path">
                {source === "cindy" ? <T>Teammate folder</T> : <T>Export file</T>}
              </Label>
              <Input
                id="bot-import-path"
                autoFocus
                spellCheck={false}
                placeholder={
                  source === "cindy" ? "/Users/me/Cindy/teammates/scout" : "/Users/me/nowledge.json"
                }
                value={path}
                onChange={(event) => setPath(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={importing} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={!ready || importing} onClick={() => void submit()}>
            <T>Import</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
