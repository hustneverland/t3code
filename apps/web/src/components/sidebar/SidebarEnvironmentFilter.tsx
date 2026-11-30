import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, LayersIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";

interface EnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function SidebarEnvironmentFilter({
  environments,
  selected,
  onChange,
}: {
  readonly environments: readonly EnvironmentOption[];
  readonly selected: EnvironmentOption | undefined;
  readonly onChange: (environmentId: EnvironmentId | null) => void;
}) {
  const gt = useGT();
  const allLabel = gt("All environments");
  return (
    <div className="mb-1 min-w-0">
      <Menu>
        <MenuTrigger
          render={<Button type="button" variant="ghost-muted" size="sm" />}
          aria-label={gt("Filter threads by environment")}
        >
          <LayersIcon aria-hidden />
          <span className="max-w-40 truncate">{selected?.label ?? allLabel}</span>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={selected?.environmentId ?? ""}
            onValueChange={(value) => onChange(value === "" ? null : EnvironmentId.make(value))}
          >
            <MenuRadioItem value="" closeOnClick>
              {allLabel}
            </MenuRadioItem>
            {environments.map(({ environmentId, label }) => (
              <MenuRadioItem key={environmentId} value={environmentId} closeOnClick>
                {label}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}
