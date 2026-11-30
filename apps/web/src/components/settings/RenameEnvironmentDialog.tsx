import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentAliases } from "../../state/environments";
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

export function RenameEnvironmentDialog({
  environmentId,
  label,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [, setAliases] = useEnvironmentAliases();
  const [name, setName] = useState(label);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = name.trim();
            setAliases((current) => {
              if (trimmed !== "") return { ...current, [environmentId]: trimmed };
              const next = { ...current };
              delete next[environmentId];
              return next;
            });
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>{gt("Rename environment")}</DialogTitle>
            <DialogDescription>
              {gt("This name is shown on this device. Leave it blank to restore the default name.")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              autoFocus
              aria-label={gt("Environment name")}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>{gt("Cancel")}</DialogClose>
            <Button type="submit">{gt("Save")}</Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
