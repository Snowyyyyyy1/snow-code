import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { renderTodoPrompt } from "@t3tools/client-runtime/state/todoThread";
import type { EnvironmentId, ProjectId, Todo } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";

export interface ConvertTodoTarget {
  readonly environmentId: EnvironmentId;
  readonly todo: Todo;
}

/** Turns a to-do into a new-thread draft: pick the project, check the prompt, then open it. */
export function ConvertTodoDialog(props: {
  readonly target: ConvertTodoTarget | null;
  /** Every to-do in the target's environment, for the subtree and ancestors. */
  readonly todos: ReadonlyArray<Todo>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly onClose: () => void;
  readonly onConvert: (projectId: ProjectId, prompt: string) => Promise<void>;
}) {
  return (
    <Dialog
      open={props.target !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      {props.target === null ? null : (
        <ConvertTodoPopup key={props.target.todo.id} {...props} target={props.target} />
      )}
    </Dialog>
  );
}

function ConvertTodoPopup(props: {
  readonly target: ConvertTodoTarget;
  readonly todos: ReadonlyArray<Todo>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly onClose: () => void;
  readonly onConvert: (projectId: ProjectId, prompt: string) => Promise<void>;
}) {
  const gt = useGT();
  const { todo } = props.target;
  const [projectId, setProjectId] = useState<ProjectId | null>(
    props.projects.find((project) => project.id === todo.projectId)?.id ??
      props.projects[0]?.id ??
      null,
  );
  const [includeAncestors, setIncludeAncestors] = useState(false);
  const [prompt, setPrompt] = useState(() =>
    renderTodoPrompt(props.todos, todo.id, { includeAncestors: false }),
  );
  const [busy, setBusy] = useState(false);
  const project = props.projects.find((candidate) => candidate.id === projectId) ?? null;
  const canConvert = project !== null && prompt.trim() !== "" && !busy;

  const convert = async () => {
    if (project === null || !canConvert) return;
    setBusy(true);
    await props.onConvert(project.id, prompt);
    setBusy(false);
  };

  return (
    <DialogPopup showCloseButton={!busy}>
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void convert();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <T>Turn to-do into a thread</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Opens a new thread with this prompt, where you pick the model and send it. The to-do
              shows the thread's state and checks itself off when the thread settles.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <label className="block space-y-1.5 text-sm">
              <span>
                <T>Project</T>
              </span>
              <Select
                value={projectId ?? ""}
                onValueChange={(value) => {
                  const next = props.projects.find((candidate) => candidate.id === value);
                  if (next !== undefined) setProjectId(next.id);
                }}
              >
                <SelectTrigger aria-label={gt`Project for the thread`}>
                  <SelectValue>{project?.title ?? gt`No project in this environment`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {props.projects.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            {todo.parentId === null ? null : (
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={includeAncestors}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    const next = checked === true;
                    setIncludeAncestors(next);
                    setPrompt(renderTodoPrompt(props.todos, todo.id, { includeAncestors: next }));
                  }}
                />
                <T>Include the to-dos it sits under</T>
              </label>
            )}
            <label className="block space-y-1.5 text-sm">
              <span>
                <T>Prompt</T>
              </span>
              <Textarea
                aria-label={gt`Prompt`}
                rows={8}
                value={prompt}
                disabled={busy}
                onChange={(event) => setPrompt(event.currentTarget.value)}
              />
            </label>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" disabled={!canConvert}>
            {busy ? <Spinner size="xs" /> : null} <T>Open thread draft</T>
          </Button>
        </DialogFooter>
      </form>
    </DialogPopup>
  );
}
