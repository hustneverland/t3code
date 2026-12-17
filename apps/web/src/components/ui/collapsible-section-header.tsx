import type { ComponentProps, ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "../../lib/utils";

const tones = {
  muted: { label: "text-sidebar-muted-foreground", line: "bg-sidebar-border/50" },
  attention: { label: "text-amber-600 dark:text-amber-400", line: "bg-amber-500/25" },
  waiting: { label: "text-warning-foreground", line: "bg-warning/25" },
  standard: { label: "text-sidebar-foreground", line: "bg-sidebar-border/50" },
  working: { label: "text-info-foreground", line: "bg-info/20" },
  snoozed: { label: "text-sidebar-foreground/80", line: "bg-primary/20" },
  emphasized: { label: "text-sidebar-foreground/80", line: "bg-sidebar-foreground/25" },
  accent: { label: "text-primary", line: "bg-primary/50" },
} as const;

export function CollapsibleSectionHeader({
  children,
  expanded,
  tone = "muted",
  variant = "default",
  accessory,
  ...buttonProps
}: Omit<ComponentProps<"button">, "className" | "style" | "aria-expanded"> & {
  expanded: boolean;
  tone?: keyof typeof tones;
  variant?: "default" | "panel" | "shelf";
  accessory?: ReactNode;
}) {
  return (
    <button
      {...buttonProps}
      type="button"
      aria-expanded={expanded}
      className={cn(
        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md text-left text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        variant === "panel" ? "ps-2 pe-2.5" : "px-2",
        variant === "shelf" && "text-sm hover:bg-sidebar-row-hover",
        variant === "shelf" && tone !== "muted" && tone !== "snoozed" && "font-semibold",
        tones[tone].label,
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
      <span
        aria-hidden
        className={cn("h-px min-w-2 flex-1", tones[tone].line, accessory && "invisible")}
      />
      {accessory}
      <ChevronDownIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 transition-transform",
          variant === "shelf" && "size-3.5",
          !expanded && "-rotate-90",
        )}
      />
    </button>
  );
}

export function SectionHeaderStatus({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 text-3xs leading-none text-destructive-foreground">{children}</span>
  );
}
