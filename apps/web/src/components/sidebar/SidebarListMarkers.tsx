import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

export function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  staticLabel?: string | undefined;
  visible: boolean;
  isDropTarget: boolean;
  /** A muted trailing count on the resting header. */
  count: number;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const showStaticDivider = !props.visible && props.staticLabel !== undefined;
  const shelf = props.marker === "pinned-header" ? "pinned" : "recent";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn(
        "relative mx-0.5",
        showStaticDivider ? "mt-2 h-8" : "pointer-events-none -mb-px h-0",
      )}
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : showStaticDivider ? (
        <CollapsibleSectionHeader
          data-sidebar-row={`shelf:${shelf}`}
          onClick={props.toggle.onToggle}
          expanded={props.toggle.expanded}
          variant="shelf"
          tone="standard"
          data-testid={`sidebar-${shelf}-shelf-toggle`}
          accessory={
            <span className="text-xs font-normal text-sidebar-muted-foreground tabular-nums">
              {props.count}
            </span>
          }
        >
          {props.staticLabel}
        </CollapsibleSectionHeader>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarSectionHeader(props: {
  marker:
    | "attention-header"
    | "owner-header"
    | "working-header"
    | "snoozed-header"
    | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  /** Short notes after the label, such as how many threads wait on the user. */
  notes?: ReactNode;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const shelf =
    props.marker === "attention-header"
      ? "attention"
      : props.marker === "owner-header"
        ? "owner"
        : props.marker === "working-header"
          ? "working"
          : props.marker === "snoozed-header"
            ? "snoozed"
            : "settled";
  const restingTone =
    shelf === "attention"
      ? "attention"
      : shelf === "owner"
        ? "standard"
        : shelf === "working"
          ? "working"
          : shelf === "snoozed"
            ? "snoozed"
            : "muted";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("relative mx-0.5 h-8", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={`shelf:${shelf}`}
        onClick={props.toggle.onToggle}
        expanded={props.toggle.expanded}
        variant="shelf"
        tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : restingTone}
        data-testid={`sidebar-${shelf}-shelf-toggle`}
        accessory={
          <span className="text-xs font-normal text-sidebar-muted-foreground tabular-nums">
            {props.count}
          </span>
        }
      >
        {/* Notes follow the label inside its truncation, so a narrow sidebar clips them first. */}
        {props.label}
        {props.notes}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}
