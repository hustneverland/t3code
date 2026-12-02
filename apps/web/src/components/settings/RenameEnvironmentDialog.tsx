import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { environmentCatalog } from "~/connection/catalog";
import { m } from "~/i18n/messages";
import {
  useEnvironment,
  useEnvironmentAliases,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { stackedThreadToast, toastManager } from "../ui/toast";

// The popup unmounts when closed, so each open starts from the current label.
function RenameEnvironmentForm({
  environmentId,
  label: currentLabel,
  onSaveStart,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onSaveStart: () => () => void;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(environmentId);
  const [aliases, setAliases] = useEnvironmentAliases();
  const [label, setLabel] = useState(currentLabel);
  const [saving, setSaving] = useState(false);
  const setEnvironmentLabel = useAtomCommand(environmentCatalog.setLabel);

  const usesCatalogLabel =
    environment !== null && environmentId !== primaryEnvironmentId && !environment.relayManaged;
  const hasLocalAlias = Object.hasOwn(aliases, environmentId);
  const canSave = !saving && (!usesCatalogLabel || label.trim() !== "" || hasLocalAlias);

  const saveLocalAlias = (trimmed: string) => {
    setAliases((current) => {
      if (trimmed !== "") return { ...current, [environmentId]: trimmed };
      if (!Object.hasOwn(current, environmentId)) return current;
      const next = { ...current };
      delete next[environmentId];
      return next;
    });
  };

  const save = async () => {
    if (!canSave) return;
    const onDone = onSaveStart();
    const trimmed = label.trim();
    if (!usesCatalogLabel || trimmed === "") {
      saveLocalAlias(trimmed);
      onDone();
      return;
    }
    setSaving(true);
    const result = await setEnvironmentLabel({ environmentId, label: trimmed });
    setSaving(false);
    if (result._tag === "Success") {
      if (hasLocalAlias) saveLocalAlias("");
      onDone();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not rename environment`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`The label was not saved.`,
      }),
    );
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Rename environment</T>
        </DialogTitle>
        {!usesCatalogLabel ? (
          <DialogDescription>
            <T>This name is shown on this device. Leave it blank to restore the default name.</T>
          </DialogDescription>
        ) : null}
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-1.5">
          <Label htmlFor="environment-label">
            <T>Label</T>
          </Label>
          <Input
            id="environment-label"
            aria-label={gt`Environment name`}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            disabled={saving}
            required={usesCatalogLabel && !hasLocalAlias}
            autoFocus
          />
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave}>
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function RenameEnvironmentDialog({
  open = true,
  onOpenChange,
  onClose,
  environmentId,
  label,
}: {
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onClose?: () => void;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const openingRef = useRef(0);
  const handleOpenChange = (nextOpen: boolean) => {
    openingRef.current += 1;
    onOpenChange?.(nextOpen);
    if (!nextOpen) onClose?.();
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-md">
        <RenameEnvironmentForm
          environmentId={environmentId}
          label={label}
          onSaveStart={() => {
            const opening = openingRef.current;
            return () => {
              if (openingRef.current === opening) handleOpenChange(false);
            };
          }}
        />
      </DialogPopup>
    </Dialog>
  );
}
