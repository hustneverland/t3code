import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { promptTitle } from "@t3tools/client-runtime/state/subagentRuntime";
import type { OrchestrationV2Subagent } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { use, useState } from "react";

import { SideThreadsOpenContext, useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";

import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { subagentStatusVisual } from "./V2LifecycleRow";
import { TimelineRowCtx } from "./timelineRowContext";

export function QuietDeliveryRow({
  task,
  anchorKey,
}: {
  readonly task: OrchestrationV2Subagent;
  readonly anchorKey: string;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const canOpen = use(SideThreadsOpenContext);
  const trigger = useSideThreadTrigger();
  const childId = task.childThreadId;
  const disclosureKey = `quiet-delivery:${task.id}`;
  const [expanded, setExpanded] = useState(() =>
    ctx.workGroupViewState.expandedEntries.has(disclosureKey),
  );
  const toggle = (open: boolean) => {
    ctx.onToggleWorkEntry(anchorKey);
    if (open) ctx.workGroupViewState.expandedEntries.add(disclosureKey);
    else ctx.workGroupViewState.expandedEntries.delete(disclosureKey);
    setExpanded(open);
  };
  const title = formatSubagentDisplayTitle(
    task.title?.trim() || promptTitle(task.prompt.trim()) || gt`Subagent`,
  );
  const result = task.result?.trim();
  const detail = result || task.progress?.trim();
  const visual = subagentStatusVisual(task.status);
  const interrupted = task.status === "interrupted" && task.cancelledRunId === undefined;
  let status = m(visual.label);
  if (task.status === "completed") status = result ? gt`Reply received` : gt`No reply`;
  if (task.status === "running") status = gt`In progress`;
  if (interrupted) status = m(msg("Interrupted"));
  const dotClass = cn(
    "size-1.5 shrink-0 rounded-full",
    visual.dotClass,
    (task.status === "waiting" || interrupted) && "bg-warning",
    task.status === "completed" && !result && "bg-muted-foreground/60",
  );

  return (
    <div className="w-full max-w-lg rounded-xl border border-border/60 bg-muted/20">
      <Collapsible open={expanded && Boolean(detail)} onOpenChange={toggle}>
        <div className="flex min-w-0 items-center pe-1">
          <CollapsibleTrigger
            disabled={!detail}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:enabled:bg-accent/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
          >
            <span aria-hidden className={dotClass} />
            <span
              className={cn("min-w-0 flex-1 font-medium", expanded ? "wrap-anywhere" : "truncate")}
            >
              {title}
            </span>
            <span
              className={cn(
                "shrink-0 text-muted-foreground",
                task.status === "failed" && "text-destructive",
              )}
            >
              {status}
            </span>
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground",
                expanded && "rotate-90",
                !detail && "invisible",
              )}
            />
          </CollapsibleTrigger>
          {canOpen && childId !== null ? (
            <SharedTooltipTrigger
              label={gt`Open subagent thread`}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Open ${{ title }}`}
                  {...trigger((intent) => ctx.onOpenThread(childId, undefined, intent))}
                />
              }
            >
              <ArrowUpRightIcon aria-hidden />
            </SharedTooltipTrigger>
          ) : null}
        </div>
        <CollapsiblePanel animate={false}>
          {expanded && detail ? (
            <div className="min-w-0 px-3 pt-1 pb-3 text-sm wrap-anywhere">
              <ChatMarkdown
                text={detail}
                threadRef={ctx.threadRef ?? undefined}
                cwd={ctx.markdownCwd}
                lineBreaks
                parseRawHtml={false}
              />
            </div>
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
