import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  type LocalApi,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import { settleAndAdvance } from "../settleAndAdvance";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider, useSidebar } from "./ui/sidebar";

// The layout cases render linked pull requests, which the personal build hides by default.
vi.mock("@t3tools/shared/forgeFeatures", () => ({ FORGE_FEATURES_ENABLED: true }));
vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

it("shows the selected environment's threads and can return to all environments", async () => {
  using stack = new DisposableStack();
  stack.defer(() => {
    removeLocalStorageItem("t3code:sidebar:environment");
    vi.mocked(useEnvironmentIdentities).mockRestore();
  });
  const local = project("local-project");
  const remote = { ...project("remote-project"), environmentId: EnvironmentId.make("remote") };
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Mac mini" },
    { environmentId: remote.environmentId, label: "Cloud desktop" },
  ]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    makeThreadFixture({
      id: ThreadId.make("local-thread"),
      projectId: local.id,
      environmentId: local.environmentId,
      title: "Local conversation",
    }),
    makeThreadFixture({
      id: ThreadId.make("remote-thread"),
      projectId: remote.id,
      environmentId: remote.environmentId,
      title: "Remote conversation",
    }),
  ]);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

  const filter = screen.getByRole("button", { name: "Filter threads by environment" });
  await expect.element(screen.getByText("Recent", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Local conversation")).toBeVisible();
  await expect.element(screen.getByText("Remote conversation")).toBeVisible();

  await filter.click();
  await page.getByRole("menuitemradio", { name: "Cloud desktop" }).click();
  await expect.element(filter).toMatchTextContent("Cloud desktop");
  await expect.element(screen.getByText("Local conversation")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Remote conversation")).toBeVisible();

  await expect.element(filter).toHaveAttribute("aria-expanded", "false");
  await filter.click();
  await page.getByRole("menuitemradio", { name: "All environments" }).click();
  await expect.element(screen.getByText("Local conversation")).toBeVisible();
});

it("shows Needs attention, Working, Pinned, and Recent section headers in Chinese", async () => {
  // Needs attention is the list with the unified inbox turned off.
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarUnifiedInboxEnabled: false });
  const local = project("local-project");
  vi.mocked(useProjects).mockReturnValue([local]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    makeThreadFixture({
      id: ThreadId.make("attention-thread"),
      projectId: local.id,
      environmentId: local.environmentId,
      title: "Unread done task",
      runtime: null,
      lastVisitedAt: "2026-06-01T11:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-done"),
        status: "completed",
        requestedAt: "2026-06-01T11:30:00.000Z",
        startedAt: "2026-06-01T11:30:00.000Z",
        completedAt: "2026-06-01T12:00:00.000Z",
        assistantMessageId: null,
      },
    }),
    makeThreadFixture({
      id: ThreadId.make("working-thread"),
      projectId: local.id,
      environmentId: local.environmentId,
      title: "Working task",
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "codex" as never,
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-06-01T12:00:00.000Z",
      },
    }),
    makeThreadFixture({
      id: ThreadId.make("pinned-thread"),
      projectId: local.id,
      environmentId: local.environmentId,
      title: "Pinned task",
      pinnedAt: "2026-06-01T12:00:00.000Z",
    }),
    makeThreadFixture({
      id: ThreadId.make("recent-thread"),
      projectId: local.id,
      environmentId: local.environmentId,
      title: "Recent task",
    }),
  ]);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
    { locale: "zh" },
  );

  const attentionHeader = screen.getByTestId("sidebar-attention-header");
  const workingHeader = screen.getByTestId("sidebar-working-header");
  const pinnedHeader = screen.getByTestId("sidebar-pinned-header");
  const recentHeader = screen.getByTestId("sidebar-pinned-divider");
  await expect.element(attentionHeader).toHaveTextContent("待处理1");
  await expect.element(workingHeader).toHaveTextContent("进行中1");
  // Pinned and Recent fold like the other shelves, with a trailing count.
  await expect.element(pinnedHeader).toHaveTextContent("置顶1");
  await expect.element(recentHeader).toHaveTextContent("最近1");

  const attentionEl = attentionHeader.element();
  const workingEl = workingHeader.element();
  const pinnedEl = pinnedHeader.element();
  const recentEl = recentHeader.element();
  expect(
    Boolean(attentionEl.compareDocumentPosition(workingEl) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
  expect(
    Boolean(workingEl.compareDocumentPosition(pinnedEl) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
  expect(
    Boolean(pinnedEl.compareDocumentPosition(recentEl) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
});

it("collapses Pinned and Recent from their headers, keeps the open thread, and remembers it", async () => {
  using stack = new DisposableStack();
  stack.defer(() => {
    removeLocalStorageItem("t3code:sidebar:pinned-expanded");
    removeLocalStorageItem("t3code:sidebar:recent-expanded");
  });
  const local = project("local-project");
  const thread = (id: string, title: string, pinnedAt?: string) =>
    makeThreadFixture({
      id: ThreadId.make(id),
      projectId: local.id,
      environmentId: local.environmentId,
      title,
      runtime: null,
      ...(pinnedAt === undefined ? {} : { pinnedAt }),
    });
  const openThread = thread("recent-open", "Open recent task");
  vi.mocked(useProjects).mockReturnValue([local]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    thread("pinned-a", "First pinned task", "2026-06-01T12:00:00.000Z"),
    thread("pinned-b", "Second pinned task", "2026-06-01T12:01:00.000Z"),
    thread("recent-other", "Other recent task"),
    openThread,
  ]);
  const threadRef = scopeThreadRef(openThread.environmentId, openThread.id);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef: threadRef,
  });
  const renderSidebar = () =>
    render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { locale: "zh" },
    );
  {
    await using screen = await renderSidebar();
    const pinnedToggle = screen.getByTestId("sidebar-pinned-shelf-toggle");
    const recentToggle = screen.getByTestId("sidebar-recent-shelf-toggle");
    await expect.element(pinnedToggle).toHaveTextContent("置顶2");
    await expect.element(recentToggle).toHaveTextContent("最近2");
    await expect.element(pinnedToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("First pinned task")).toBeInTheDocument();

    // The shift guard drops pointer presses on a row that just appeared; keys pass.
    pinnedToggle.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(pinnedToggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(pinnedToggle).toHaveTextContent("置顶2");
    await expect.element(screen.getByText("First pinned task")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Second pinned task")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Other recent task")).toBeInTheDocument();

    // Left arrow collapses an open shelf header, as on the other shelves.
    recentToggle.element().focus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(recentToggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Other recent task")).not.toBeInTheDocument();
    // The open thread stays listed under its collapsed shelf.
    await expect.element(screen.getByText("Open recent task")).toBeInTheDocument();
  }
  expect(localStorage.getItem("t3code:sidebar:pinned-expanded")).toBe("false");
  expect(localStorage.getItem("t3code:sidebar:recent-expanded")).toBe("false");

  await using screen = await renderSidebar();
  const pinnedToggle = screen.getByTestId("sidebar-pinned-shelf-toggle");
  await expect.element(pinnedToggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("First pinned task")).not.toBeInTheDocument();
  pinnedToggle.element().focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(pinnedToggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("First pinned task")).toBeInTheDocument();
  await expect.element(screen.getByText("Second pinned task")).toBeInTheDocument();
});

it("lists owner threads between Pinned and Recent, in Chinese", async () => {
  // Needs attention is the list with the unified inbox turned off.
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarUnifiedInboxEnabled: false });
  const local = project("local-project");
  const fixture = (id: string, title: string, overrides: object = {}) =>
    makeThreadFixture({
      id: ThreadId.make(id),
      projectId: local.id,
      environmentId: local.environmentId,
      title,
      runtime: null,
      ...overrides,
    });
  vi.mocked(useProjects).mockReturnValue([local]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    fixture("attention-thread", "Unread done task", {
      lastVisitedAt: "2026-06-01T11:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-done"),
        status: "completed",
        requestedAt: "2026-06-01T11:30:00.000Z",
        startedAt: "2026-06-01T11:30:00.000Z",
        completedAt: "2026-06-01T12:00:00.000Z",
        assistantMessageId: null,
      },
    }),
    fixture("working-thread", "Working task", {
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "codex" as never,
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-06-01T12:00:00.000Z",
      },
    }),
    fixture("pinned-thread", "Pinned task", { pinnedAt: "2026-06-01T12:00:00.000Z" }),
    fixture("owner-idle", "【负责人】周报汇总", {
      latestUserMessageAt: "2026-06-01T10:00:00.000Z",
    }),
    fixture("owner-approval", "  【负责人·盯群】企微群值守", { hasPendingApprovals: true }),
    fixture("owner-overdue", "【负责人】发版跟进", {
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2026-06-01T11:00:00.000Z",
    }),
    fixture("owner-snoozed", "【负责人·AI】评审团", {
      latestUserMessageAt: "2026-06-01T08:00:00.000Z",
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    }),
    fixture("owner-pinned", "【负责人：财务】月结", { pinnedAt: "2026-06-01T12:00:00.000Z" }),
    fixture("not-owner", "和负责人确认排期"),
  ]);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
    { locale: "zh" },
  );

  const attentionHeader = screen.getByTestId("sidebar-attention-header");
  const ownerHeader = screen.getByTestId("sidebar-owner-header");
  const workingHeader = screen.getByTestId("sidebar-working-header");
  const pinnedHeader = screen.getByTestId("sidebar-pinned-header");
  await expect.element(ownerHeader).toHaveTextContent("负责人 · 1 个等你5");
  await expect.element(attentionHeader).toHaveTextContent("待处理1");

  const follows = (first: Element, second: Element) =>
    Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(follows(attentionHeader.element(), workingHeader.element())).toBe(true);
  expect(follows(workingHeader.element(), pinnedHeader.element())).toBe(true);
  expect(follows(pinnedHeader.element(), ownerHeader.element())).toBe(true);

  // Waiting on the user, then the missed check-in, then newest activity.
  const ownerRows = [...document.querySelectorAll('[data-sidebar-parent="shelf:owner"]')];
  expect(ownerRows.map((row) => row.getAttribute("data-sidebar-row"))).toEqual(
    ["owner-approval", "owner-overdue", "owner-idle", "owner-snoozed", "owner-pinned"].map(
      (id) => `${local.environmentId}:${id}`,
    ),
  );
  expect(ownerRows[0]?.textContent).toContain("盯群");
  expect(ownerRows[0]?.textContent).toContain("企微群值守");
  expect(ownerRows[0]?.textContent).not.toContain("【负责人");
  expect(ownerRows[1]?.textContent).toContain("已过回执时间");
  expect(ownerRows[3]?.textContent).toContain("AI");
  expect(ownerRows[3]?.textContent).toContain("下次回执");
  expect(ownerRows[4]?.textContent).toContain("财务");
  // Owners show only on their shelf: no snoozed or pinned copy, and look-alike titles stay out.
  expect(document.querySelector('[data-testid="sidebar-snoozed-header"]')).toBeNull();
  expect(follows(ownerRows[4]!, screen.getByTestId("sidebar-pinned-divider").element())).toBe(true);
  await expect.element(screen.getByText("和负责人确认排期")).toBeVisible();
  expect(ownerRows.some((row) => row.textContent?.includes("和负责人确认排期") === true)).toBe(
    false,
  );
});

describe("owner shelf follow-ups", () => {
  const local = project("local-project");
  const fixture = (id: string, title: string, overrides: object = {}) =>
    makeThreadFixture({
      id: ThreadId.make(id),
      projectId: local.id,
      environmentId: local.environmentId,
      title,
      runtime: null,
      ...overrides,
    });

  it("mirrors running owners and pins in Working without duplicating search or moving their homes", async () => {
    using stack = new DisposableStack();
    stack.defer(() => removeLocalStorageItem("t3code:sidebar:working-expanded"));
    const running = { remoteWorking: true, pinnedAt: "2026-06-01T12:00:00.000Z" };
    const lead = fixture("lead", "【负责人·AI】Review lead", running);
    const pin = fixture("pin", "Review pin", running);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(readEnvironmentScope).mockReset();
      vi.mocked(useEnvironmentScope).mockReset();
    });
    vi.mocked(useProjects).mockReturnValue([local]);
    vi.mocked(useQuietThreadShells).mockReturnValue([lead, pin]);
    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());
    const rows = (shelf: string) => [
      ...document.querySelectorAll<HTMLElement>(
        `li[data-thread-item] [data-sidebar-parent="shelf:${shelf}"]`,
      ),
    ];
    const homes = () => [...rows("owner"), ...rows("pinned")];
    const originals = homes();
    expect(originals).toHaveLength(2);
    expect(rows("working")).toHaveLength(2);
    const rowIds = [...originals, ...rows("working")].map((row) =>
      row.getAttribute("data-sidebar-row"),
    );
    expect(new Set(rowIds).size).toBe(4);
    expect(rows("working")[0]?.textContent).toContain("Review lead");
    expect(rows("working")[0]?.textContent).not.toContain("【负责人");
    for (const row of [rows("working")[0]!, rows("pinned")[0]!]) {
      row.focus();
      await userEvent.keyboard("{F2}");
      const editor = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(editor).toBeVisible();
      expect(row.contains(editor.element())).toBe(true);
      await userEvent.keyboard("{Escape}");
    }
    const toggle = screen.getByTestId("sidebar-working-shelf-toggle");
    await toggle.click();
    expect(rows("working")).toHaveLength(0);
    expect(homes()).toEqual(originals);
    await toggle.click();
    expect(rows("working")).toHaveLength(2);
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await search.fill("Review");
    expect(document.querySelectorAll("#sidebar-thread-search-results [role=option]")).toHaveLength(
      2,
    );
    await search.fill("");
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...lead, remoteWorking: false },
      { ...pin, remoteWorking: false },
    ]);
    await screen.rerender(tree());
    expect(rows("working")).toHaveLength(0);
    expect(homes()).toHaveLength(2);
  });

  it("keeps settled owners out, names empty owners, shows idle, and counts only decisions", async () => {
    // The shelf counts owners waiting on the user only while the unified inbox is off; with it
    // on they list under Waiting on you instead.
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarUnifiedInboxEnabled: false });
    vi.mocked(useProjects).mockReturnValue([local]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      fixture("owner-approval", "【负责人】审批中", { hasPendingApprovals: true }),
      fixture("owner-untitled", "【负责人·财务】", {
        latestUserMessageAt: "2026-06-01T10:00:00.000Z",
      }),
      fixture("owner-unread-done", "【负责人】已完成未读", {
        lastVisitedAt: "2026-06-01T08:00:00.000Z",
        latestRun: {
          runId: RunId.make("run-owner-done"),
          status: "completed",
          requestedAt: "2026-06-01T09:00:00.000Z",
          startedAt: "2026-06-01T09:00:00.000Z",
          completedAt: "2026-06-01T09:30:00.000Z",
          assistantMessageId: null,
        },
      }),
      // No environment config has loaded, so the sidebar cannot place it on the Settled shelf yet.
      fixture("owner-settled", "【负责人】已收口", {
        settledOverride: "settled",
        settledAt: "2026-06-01T07:00:00.000Z",
      }),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { locale: "zh" },
    );

    await expect
      .element(screen.getByTestId("sidebar-owner-header"))
      .toHaveTextContent("负责人 · 1 个等你3");
    const ownerRows = [...document.querySelectorAll('[data-sidebar-parent="shelf:owner"]')];
    const rowById = (id: string) =>
      ownerRows.find(
        (row) => row.getAttribute("data-sidebar-row") === `${local.environmentId}:${id}`,
      );
    expect(rowById("owner-settled")).toBeUndefined();
    expect(rowById("owner-untitled")?.textContent).toContain("未命名");
    expect(rowById("owner-untitled")?.textContent).toContain("财务");
    expect(rowById("owner-untitled")?.textContent).not.toContain("【负责人");
    expect(rowById("owner-untitled")?.textContent).toContain("空闲");
    expect(rowById("owner-approval")?.textContent).not.toContain("空闲");
  });

  it("offers Wake for an owner whose check-in is still ahead", async () => {
    using stack = new DisposableStack();
    const snoozed = fixture("owner-snoozed", "【负责人·AI】评审团", {
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([local]);
    vi.mocked(useQuietThreadShells).mockReturnValue([snoozed]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          local.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("评审团").first();
    await expect.element(row).toBeInTheDocument();
    expect(row.element().closest("[data-sidebar-row]")?.getAttribute("data-sidebar-parent")).toBe(
      "shelf:owner",
    );
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const items = (show.mock.lastCall?.[0] ?? []) as ReadonlyArray<{ id?: string }>;
    const ids = items.map((item) => item.id);
    expect(ids).toContain("unsnooze");
    expect(ids).not.toContain("snooze");
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

describe.each(["owner", "working"])("owner shelf settle sweep from %s", (shelf) => {
  it("skips snoozed owners when sweeping Settle, and gives them Wake instead of Snooze and Settle", async () => {
    using stack = new DisposableStack();
    const web = project("web");
    const ownerRow = (id: string, title: string, at: string, extra: object = {}) =>
      makeThreadFixture({
        environmentId: web.environmentId,
        id: ThreadId.make(id),
        projectId: web.id,
        title,
        runtime: null,
        latestUserMessageAt: at,
        ...extra,
      });
    const first = ownerRow("owner-a", "【负责人】甲", "2026-06-01T12:00:00.000Z", {
      remoteWorking: shelf === "working",
    });
    const snoozed = ownerRow("owner-b", "【负责人】乙", "2026-06-01T11:00:00.000Z", {
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
      pinnedAt: "2026-06-01T09:00:00.000Z",
    });
    // A sweep over Working can include an owner and a pin whose home shelves are different.
    const last =
      shelf === "working"
        ? ownerRow("pin-c", "丙", "2026-06-01T10:00:00.000Z", {
            pinnedAt: "2026-06-01T09:00:00.000Z",
            remoteWorking: true,
          })
        : ownerRow("owner-c", "【负责人】丙", "2026-06-01T10:00:00.000Z");
    const command = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([web]);
    vi.mocked(useQuietThreadShells).mockReturnValue([first, snoozed, last]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          web.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(command);
    stack.defer(() => {
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });
    for (const thread of [first, snoozed, last]) {
      stack.defer(() =>
        ThreadUndo.invalidate(
          "settle",
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      );
    }
    // A snoozed owner with an unsent draft still offers Discard draft beside Wake.
    const initialDrafts = useComposerDraftStore.getState();
    stack.defer(() => useComposerDraftStore.setState(initialDrafts, true));
    initialDrafts.setPrompt(scopeThreadRef(snoozed.environmentId, snoozed.id), "未发送草稿");
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rowOf = (thread: EnvironmentThreadShell) =>
      screen.container.querySelector<HTMLElement>(
        `[data-sidebar-parent="shelf:${thread === snoozed ? "owner" : shelf}"][data-sidebar-row$="${scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}"]`,
      )!;
    await expect.element(page.elementLocator(rowOf(last))).toBeInTheDocument();
    const snoozedRow = page.elementLocator(rowOf(snoozed));
    await expect
      .element(snoozedRow.getByRole("button", { name: "Wake thread now" }))
      .toBeInTheDocument();
    expect(rowOf(snoozed).querySelector('button[aria-label="Settle thread"]')).toBeNull();
    expect(rowOf(snoozed).querySelector('button[aria-label="Snooze thread"]')).toBeNull();
    expect(rowOf(snoozed).querySelector('button[aria-label="Discard draft"]')).not.toBeNull();

    const settleButton = rowOf(first).querySelector<HTMLElement>(
      'button[aria-label="Settle thread"]',
    )!;
    const start = settleButton.getBoundingClientRect();
    const end = rowOf(last).getBoundingClientRect();
    const pointer = (type: string, target: EventTarget, x: number, y: number) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerId: 1,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    const x = start.left + start.width / 2;
    pointer("pointerdown", settleButton, x, start.top + start.height / 2);
    for (const y of [
      start.bottom + 20,
      rowOf(snoozed).getBoundingClientRect().top + 10,
      end.top + 10,
    ]) {
      pointer("pointermove", document, x, y);
    }
    pointer("pointerup", document, x, end.top + 10);

    await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(2));
    const settledIds = command.mock.calls.map(([request]) => request.input.threadId);
    expect(settledIds).toEqual(expect.arrayContaining([first.id, last.id]));
    expect(settledIds).not.toContain(snoozed.id);
  });
});

describe("sidebar numbered jumps over snoozed rows", () => {
  it("reaches a snoozed owner like any other listed row, as an open Snoozed shelf does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");
    stack.defer(() => localStorage.removeItem("t3code:sidebar:snoozed-expanded"));
    const web = project("web");
    const wakeLater = {
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    };
    const owner = makeThreadFixture({
      environmentId: web.environmentId,
      id: ThreadId.make("owner-snoozed"),
      projectId: web.id,
      title: "【负责人】评审团",
      runtime: null,
      ...wakeLater,
    });
    const plain = { ...threadShell(web.id, 0), environmentId: web.environmentId, runtime: null };
    const snoozedPlain = {
      ...threadShell(web.id, 1),
      environmentId: web.environmentId,
      runtime: null,
      ...wakeLater,
    };
    vi.mocked(useProjects).mockReturnValue([web]);
    vi.mocked(useQuietThreadShells).mockReturnValue([plain, owner, snoozedPlain]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          web.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });
    // The open thread sits on the open Snoozed shelf.
    const threadRef = scopeThreadRef(snoozedPlain.environmentId, snoozedPlain.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByTestId("sidebar-snoozed-header")).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    const path = (thread: { readonly id: string }) => `/${web.environmentId}/${thread.id}`;
    // Owners, then Recent, then the open Snoozed shelf: snoozed rows stay in the keyboard order.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe(path(plain)));
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe(path(owner)));
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe(path(plain)));
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar project labels for older records", () => {
  it.each(["repository", "repository_path", "separate"] as const)(
    "keeps names on pinned and unpinned threads when grouping by %s",
    async (mode) => {
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        sidebarProjectGroupingMode: mode,
      });
      const older = { ...project("older"), title: "Desktop", workspaceRoot: "/projects/Desktop" };
      const newer = {
        ...older,
        id: ProjectId.make("newer"),
        updatedAt: "2026-01-02T00:00:00.000Z",
      };
      const pinned = {
        ...threadShell(older.id, 0),
        pinnedAt: "2026-01-03T00:00:00.000Z",
      };
      const unpinned = threadShell(older.id, 1);
      const current = threadShell(newer.id, 2);
      const threadRef = scopeThreadRef(older.environmentId, unpinned.id);
      vi.mocked(useProjects).mockReturnValue([older, newer]);
      vi.mocked(useQuietThreadShells).mockReturnValue([pinned, unpinned, current]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: scopeProjectRef(newer.environmentId, newer.id),
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn(),
        routeDraftId: null,
        routeThreadRef: threadRef,
      });

      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      for (const thread of [pinned, unpinned, current]) {
        const row = screen.getByRole("button", { name: new RegExp(thread.title) });
        await expect.element(row.getByText("Desktop", { exact: true })).toBeInTheDocument();
      }
    },
  );
});

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : null,
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar settle and advance", () => {
  it("advances from the parent row when settling an open linked delegated task", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const local = project("local-work");
    const linked = { ...project("linked-work"), environmentId: EnvironmentId.make("linked") };
    const first = { ...threadShell(local.id, 0), activeOrderKey: "aa" };
    const parent = { ...threadShell(local.id, 1), activeOrderKey: "ba" };
    const next = { ...threadShell(local.id, 2), activeOrderKey: "ca" };
    const parentRef = scopeThreadRef(parent.environmentId, parent.id);
    const child = makeThreadFixture({
      environmentId: linked.environmentId,
      projectId: linked.id,
      id: ThreadId.make("delegated-task"),
      delegatedFrom: { ...parentRef, title: parent.title },
    });
    const childRef = scopeThreadRef(child.environmentId, child.id);
    stack.defer(() => ThreadUndo.invalidate("settle", scopedThreadKey(childRef)));

    vi.mocked(useProjects).mockReturnValue([local, linked]);
    vi.mocked(useQuietThreadShells).mockReturnValue([first, parent, next, child]);
    vi.mocked(useDelegatedUnderParent).mockReturnValue(new Set([threadKey(childRef)]));
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    let childShell = child;
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      scopedThreadKey(ref) === scopedThreadKey(childRef) ? childShell : null,
    );
    const settle = vi.fn().mockImplementation(() => {
      childShell = { ...child, settledOverride: "settled", settledAt: child.createdAt };
      return Promise.resolve(AsyncResult.success(undefined));
    });
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useDelegatedUnderParent).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(readThreadShell).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: [`/${linked.environmentId}/${child.id}`] }),
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(<RouterProvider router={router} />, {
      // The sidebar reads the thread params from this router.
      router: false,
    });
    const row = (ref: ScopedThreadRef) =>
      screen.container.querySelector(`[data-sidebar-row="${scopedThreadKey(ref)}"]`);
    expect(row(parentRef)).toHaveAttribute("aria-current", "page");
    expect(row(childRef)).toBeNull();

    await act(() => expect(settleAndAdvance(childRef)).toBe(true));

    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: linked.environmentId,
      input: { threadId: child.id },
    });
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${local.environmentId}/${next.id}`),
    );
  });
});

describe("sidebar thread menu", () => {
  it("identifies the thread and reports how its menu opened", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
    expect(show.mock.lastCall?.[0][0]).toEqual({
      id: "thread-label",
      label: thread.title,
      header: true,
    });
  });
});

function MobileSheetProbe() {
  const { openMobile, setOpenMobile } = useSidebar();
  return (
    <button type="button" onClick={() => setOpenMobile(true)}>
      {openMobile ? "Sheet open" : "Sheet closed"}
    </button>
  );
}

async function usePhoneViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("sidebar thread menu on a phone", () => {
  it("closes the sheet when New thread on branch starts the thread", async () => {
    await using _viewport = await usePhoneViewport();
    const activeProject = project("active");
    const thread = makeThreadFixture({
      environmentId: EnvironmentId.make("local"),
      id: ThreadId.make("thread-branch"),
      projectId: activeProject.id,
      title: "Branch thread",
      branch: "feature/login",
    });
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue("new-thread-on-branch");
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await expect.element(screen.getByRole("button", { name: "Sheet open" })).toBeInTheDocument();
    await userEvent.click(screen.getByText("Branch thread").first(), { button: "right" });
    await vi.waitFor(() => expect(startThread).toHaveBeenCalledTimes(1));
    expect(startThread.mock.lastCall?.[1]).toMatchObject({ branch: "feature/login" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });

  it("closes the sheet when Add project opens the picker, as New thread does", async () => {
    await using _viewport = await usePhoneViewport();
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await userEvent.click(screen.getByRole("button", { name: "Add project" }));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });
});

describe("sidebar selection menu", () => {
  it("counts only the selected threads Settle will settle", async () => {
    const activeProject = project("active");
    const activeThread = threadShell(activeProject.id, 0);
    const settledThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("thread-1"),
      title: "Thread 1",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const settledRef = { environmentId: activeProject.environmentId, threadId: settledThread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, settledThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: settledRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: settledRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    selection.toggleThread(
      scopedThreadKey(scopeThreadRef(activeProject.environmentId, activeThread.id)),
    );
    selection.toggleThread(scopedThreadKey(settledRef));
    await userEvent.click(screen.getByText("Thread 0").first(), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const settleItem = show.mock.lastCall?.[0].find((item: { id: string }) => item.id === "settle");
    expect(settleItem?.label).toBe("Settle (1)");
    selection.clearSelection();
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "title beside the project icon",
      layout: {
        top: ["projectIcon", "title", "spacer", "time"],
        middle: ["projectName"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "spacers in odd places",
      layout: {
        top: ["spacer", "spacer", "projectIcon", "time", "spacer"],
        middle: ["spacer", "title", "spacer", "agents"],
        bottom: ["spacer", "projectName", "spacer", "branch", "spacer"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, default layout",
      layout: {},
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: layout });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("github"),
              host: "github.com",
              scope: "pingdotgg/t3code",
              key: "123",
              projectId: shortProject.id,
              url: "https://github.com/pingdotgg/t3code/issues/123",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "#123",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    const serverConfig = {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [environmentId, serverConfig],
        [remoteId, serverConfig],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;
      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let working: Node | null = null;
        while (working === null && walker.nextNode()) {
          if (walker.currentNode.textContent === "Working") working = walker.currentNode;
        }
        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      // Hover swaps the status label for the row's controls.
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });
});
