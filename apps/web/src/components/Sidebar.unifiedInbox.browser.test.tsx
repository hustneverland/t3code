import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DecisionRequestId,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  type DecisionRequest,
  type UnifiedInboxSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { readLocalApi } from "../localApi";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { readUnifiedInboxSnapshot, useUnifiedInboxSnapshots } from "../state/unifiedInbox";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";
import { toastManager } from "./ui/toast";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/unifiedInbox", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../state/use-atom-command", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");
const local: Project = {
  id: ProjectId.make("local-project"),
  environmentId,
  title: "local-project",
  workspaceRoot: "/projects/local-project",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};
const at = (minute: number) => `2026-12-11T05:${String(minute).padStart(2, "0")}:00.000Z`;
const NOW_MINUTE = "2026-12-11T05:40";

const run = (minute: number, status: "completed" | "failed" = "completed") => ({
  runId: RunId.make(`run-${minute}`),
  status,
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: at(minute),
  assistantMessageId: null,
});

/** A stopped thread the user has read, on a server that tracks the user's chain. */
function thread(id: string, title: string, overrides: ThreadFixtureOverrides = {}) {
  return makeThreadFixture({
    id: ThreadId.make(id),
    projectId: local.id,
    environmentId,
    title,
    runtime: null,
    latestRun: run(10),
    lastVisitedAt: at(20),
    userChainCompletedAt: null,
    latestRunInUserChain: false,
    ...overrides,
  });
}

const ownerWaiting = thread("owner-waiting", "【负责人·AI】Release watch", {
  hasPendingApprovals: true,
  pendingRequestAt: at(30),
});
const ownerIdle = thread("owner-idle", "【负责人】Weekly report");
const pinnedWaiting = thread("pinned-waiting", "Pinned question", {
  pinnedAt: at(0),
  hasPendingUserInput: true,
  pendingRequestAt: at(35),
});
const answered = thread("answered", "Budget question", {
  latestRun: run(30),
  userChainCompletedAt: at(30),
  latestRunInUserChain: true,
});
// A scheduled run nobody read: it asks nothing of the user.
const background = thread("background", "Scheduled digest", { latestRun: run(30) });
const failed = thread("failed", "Broken build", {
  latestRun: run(30, "failed"),
  latestRunInUserChain: true,
});
const ALL_THREADS = [ownerWaiting, ownerIdle, pinnedWaiting, answered, background, failed];

const redRequest: DecisionRequest = {
  id: DecisionRequestId.make("req-red"),
  threadId: ownerIdle.id,
  raisedByThreadId: ownerIdle.id,
  title: "Send the corrected reports?",
  reason: "It goes out to customers",
  category: "external_send",
  recommendation: "Wait for the review",
  options: ["Wait for the review", "Send now"],
  externalRef: null,
  deadlineAt: null,
  createdAt: "2026-12-11T03:40:00.000Z",
};

function snapshot(overrides: Partial<UnifiedInboxSnapshot> = {}): UnifiedInboxSnapshot {
  return {
    decisionRequests: [redRequest],
    approvalCards: [
      {
        cardId: "card-3868",
        inboxId: 3868,
        title: "Release needs your sign-off",
        summary: "Runs the corrected migration",
        options: [
          { key: "a", label: "Approve after lunch" },
          { key: "b", label: "Test server first" },
        ],
        expiresAt: at(52),
        createdAt: at(0),
      },
    ],
    approvalSync: { configured: true, syncedAt: at(39), failing: false },
    ...overrides,
  };
}

/** Resets what the mocked hooks return and restores client settings when the test ends. */
function setup(input: {
  readonly threads?: ReadonlyArray<ReturnType<typeof thread>>;
  readonly snapshot?: UnifiedInboxSnapshot | null;
  readonly unifiedInbox?: boolean;
  readonly oldServer?: boolean;
}) {
  const stack = new DisposableStack();
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarUnifiedInboxEnabled: input.unifiedInbox ?? true,
  });
  const send = vi.fn().mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  const showSnapshot = (next: UnifiedInboxSnapshot | null) => {
    vi.mocked(useUnifiedInboxSnapshots).mockImplementation((enabled) =>
      enabled && next !== null ? [{ environmentId, snapshot: next }] : [],
    );
    vi.mocked(readUnifiedInboxSnapshot).mockReturnValue(next);
  };
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [
        environmentId,
        {
          environment: { capabilities: input.oldServer ? {} : { unifiedInbox: true } },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
  );
  vi.mocked(useProjects).mockReturnValue([local]);
  vi.mocked(useQuietThreadShells).mockReturnValue([...(input.threads ?? ALL_THREADS)]);
  vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
  vi.mocked(useOrchestrationCommand).mockReturnValue(send);
  showSnapshot(input.snapshot === undefined ? snapshot() : input.snapshot);
  stack.defer(() => {
    __setClientSettingsForTests(previousSettings);
    vi.mocked(useServerConfigs).mockReset();
    vi.mocked(useProjects).mockReset();
    vi.mocked(useQuietThreadShells).mockReset();
    vi.mocked(useNowMinute).mockReset();
    vi.mocked(useOrchestrationCommand).mockReset();
    vi.mocked(useUnifiedInboxSnapshots).mockReset();
    vi.mocked(readUnifiedInboxSnapshot).mockReset();
    for (const key of ["attention", "inbox-answered", "inbox-problems"]) {
      removeLocalStorageItem(`t3code:sidebar:${key}-expanded`);
    }
  });
  return { send, showSnapshot, [Symbol.dispose]: () => stack.dispose() };
}

const sidebar = () => (
  <SidebarProvider>
    <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
  </SidebarProvider>
);
const keyOf = (entry: { readonly id: ThreadId }) =>
  scopedThreadKey(scopeThreadRef(environmentId, entry.id));
const rowOf = (container: HTMLElement, entry: { readonly id: ThreadId }) =>
  container.querySelector<HTMLElement>(`[data-sidebar-row="${keyOf(entry)}"]`);
// The list drops pointer presses on rows that just moved, so tests activate with the keyboard.
async function press(target: { readonly element: () => Element }) {
  (target.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
}
const rowsUnder = (container: HTMLElement, shelf: string) =>
  [...container.querySelectorAll(`[data-sidebar-parent="shelf:${shelf}"]`)].map((row) =>
    row.getAttribute("data-sidebar-row"),
  );

it("lists what waits on the user first and folds answers and problems, in Chinese", async () => {
  using _setup = setup({});
  await using screen = await render(sidebar(), { locale: "zh" });

  const header = screen.getByTestId("sidebar-attention-header");
  await expect.element(header).toMatchTextContent("等你处理4");
  // The approval card, the red-line request, then the threads by the longest wait. A waiting
  // owner and a waiting pinned thread leave their own sections.
  expect(rowsUnder(screen.container, "attention")).toEqual([
    `inbox:approval-card:${environmentId}:card-3868`,
    `inbox:decision-request:${environmentId}:req-red`,
    keyOf(ownerWaiting),
    keyOf(pinnedWaiting),
  ]);
  expect(rowOf(screen.container, ownerWaiting)?.textContent).toContain("Release watch");
  expect(rowOf(screen.container, ownerWaiting)?.textContent).not.toContain("【负责人");
  expect(rowsUnder(screen.container, "owner")).toEqual([keyOf(ownerIdle)]);
  expect(rowsUnder(screen.container, "pinned")).toEqual([]);
  await expect
    .element(screen.getByTestId("sidebar-inbox-approval"))
    .toMatchTextContent("审批卡 · 剩 12 分钟");
  await expect
    .element(screen.getByTestId("sidebar-inbox-decision"))
    .toMatchTextContent("红线 · 对客户或外部发送");
  await expect.element(screen.getByTestId("sidebar-inbox-answered")).toMatchTextContent("答完了 1");
  await expect.element(screen.getByTestId("sidebar-inbox-problems")).toMatchTextContent("出问题 1");

  // Answers, problems and unread background runs stay in Recent; the answer is marked there.
  expect(rowsUnder(screen.container, "recent").toSorted()).toEqual(
    [keyOf(answered), keyOf(background), keyOf(failed)].toSorted(),
  );
  expect(rowOf(screen.container, answered)?.textContent).toContain("答完了");
  expect(rowOf(screen.container, background)?.textContent).not.toContain("答完了");
  expect(
    rowOf(screen.container, background)
      ?.querySelector('[data-testid="sidebar-unread-dot"]')
      ?.classList.contains("bg-info"),
  ).toBe(true);
});

it("opens the Answered line into rows that lead to their threads", async () => {
  using _setup = setup({});
  await using screen = await render(sidebar());

  const fold = screen.getByTestId("sidebar-inbox-answered").getByRole("button");
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByTestId("sidebar-inbox-answered-row")).not.toBeInTheDocument();
  const problems = screen.getByTestId("sidebar-inbox-problems").getByRole("button");
  expect(problems.element().getBoundingClientRect().top).toBe(
    fold.element().getBoundingClientRect().top,
  );
  await press(problems);
  await expect.element(screen.getByTestId("sidebar-inbox-problems-row")).toBeVisible();
  await press(fold);
  await expect.element(problems).toHaveAttribute("aria-expanded", "true");
  const reference = screen.getByTestId("sidebar-inbox-answered-row").getByRole("button");
  await expect.element(reference).toMatchTextContent("Budget question");
  // The thread itself did not move.
  expect(rowsUnder(screen.container, "recent")).toContain(keyOf(answered));

  await press(reference);
  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe(`/${environmentId}/${answered.id}`),
  );
});

it("sends the recommendation as the user's message and hides the card until the next snapshot", async () => {
  using context = setup({});
  await using screen = await render(sidebar());

  const card = screen.getByTestId("sidebar-inbox-decision");
  await expect.element(card).toMatchTextContent("Waited 2h");
  await press(card.getByRole("button", { name: "Go with the recommendation" }));

  await expect.element(card).not.toBeInTheDocument();
  expect(context.send).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: expect.objectContaining({
      threadId: redRequest.threadId,
      dispatchMode: "queue",
      message: {
        messageId: expect.stringMatching(/^decision-accept:req-red:[0-9a-f-]{36}$/),
        role: "user",
        text: 'Go with the recommendation for "Send the corrected reports?": Wait for the review',
        attachments: [],
      },
    }),
  });
  await expect
    .element(screen.getByTestId("sidebar-attention-header"))
    .toMatchTextContent("Waiting on you3");

  // A snapshot that still holds the request brings the card back.
  context.showSnapshot(snapshot());
  await screen.rerender(sidebar());
  await expect.element(card).toBeInTheDocument();

  // A send that fails leaves the card in place.
  context.send.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))));
  using toast = vi.spyOn(toastManager, "add");
  await press(card.getByRole("button", { name: "Go with the recommendation" }));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
  await expect.element(card).toBeInTheDocument();
  await expect
    .element(card.getByRole("button", { name: "Go with the recommendation" }))
    .toBeEnabled();
});

it("replies from the card: empty sends nothing, Escape closes, Enter sends the typed text", async () => {
  using context = setup({});
  await using screen = await render(sidebar());

  const card = screen.getByTestId("sidebar-inbox-decision");
  await press(card.getByRole("button", { name: "Reply", exact: true }));
  const input = card.getByRole("textbox", { name: "Reply to this request" });
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(context.send).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await expect.element(input).not.toBeInTheDocument();

  await press(card.getByRole("button", { name: "Reply", exact: true }));
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("Send it Friday{Enter}");
  await expect.element(card).not.toBeInTheDocument();
  expect(context.send).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: expect.objectContaining({
      threadId: redRequest.threadId,
      dispatchMode: "queue",
      message: expect.objectContaining({
        messageId: expect.stringMatching(/^decision-reply:req-red:[0-9a-f-]{36}$/),
        text: "Send it Friday",
      }),
    }),
  });
});

it("shows the reason and options of a request in place", async () => {
  using _setup = setup({});
  await using screen = await render(sidebar());

  const card = screen.getByTestId("sidebar-inbox-decision");
  await expect.element(card).toMatchTextContent("Recommendation: Wait for the review");
  await expect.element(card).not.toMatchTextContent("Why only you");
  await press(card.getByRole("button", { name: "Send the corrected reports?" }));
  await expect.element(card).toMatchTextContent("Why only you: It goes out to customers");
  await expect.element(card).toMatchTextContent("Send now");
});

it("keeps a linked request read-only when the pending center card disappears", async () => {
  const decisionRequests = [{ ...redRequest, externalRef: "center:inbox:3868" }];
  using context = setup({ snapshot: snapshot({ decisionRequests }) });
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(sidebar());
  await expect.element(screen.getByTestId("sidebar-inbox-approval")).toBeInTheDocument();
  context.showSnapshot(snapshot({ decisionRequests, approvalCards: [] }));
  await screen.rerender(sidebar());
  const card = screen.getByTestId("sidebar-inbox-decision");
  await expect.element(card).toBeInTheDocument();
  await expect
    .element(card.getByRole("button", { name: "Go with the recommendation" }))
    .not.toBeInTheDocument();
  await expect.element(card.getByRole("button", { name: "Reply" })).not.toBeInTheDocument();
  await press(card.getByRole("button", { name: "Decide in DingTalk" }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith("详情 3868");
  await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
  expect(context.send).not.toHaveBeenCalled();
});

it("leaves an approval card to DingTalk: it copies the command and offers no answer", async () => {
  using _setup = setup({});
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(sidebar());

  const card = screen.getByTestId("sidebar-inbox-approval");
  await expect.element(card).toMatchTextContent("Approval card · 12 min left");
  await expect.element(card).toMatchTextContent("Approve after lunch");
  // Its options are text: the only buttons are the two that lead elsewhere.
  expect(card.getByRole("button").all()).toHaveLength(1);
  await press(card.getByRole("button", { name: "Decide in DingTalk" }));

  expect(writeText).toHaveBeenCalledExactlyOnceWith("详情 3868");
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "success",
        title: 'Copied "详情 3868". Send it to the approval bot in DingTalk.',
      }),
    ),
  );
});

it("picks an option of an approval card here after a confirm, when the host can decide", async () => {
  using _setup = setup({
    snapshot: snapshot({
      approvalSync: { configured: true, syncedAt: at(39), failing: false, canDecide: true },
    }),
  });
  const actual = await vi.importActual<typeof import("../state/use-atom-command")>(
    "../state/use-atom-command",
  );
  const decide = vi
    .fn()
    .mockResolvedValue(
      AsyncResult.success({ outcome: "decided", decisionLabel: "Approve after lunch" }),
    );
  vi.mocked(useAtomCommand).mockImplementation(((command, options) =>
    (command as unknown) === serverEnvironment.decideCenterApprovalCard
      ? decide
      : actual.useAtomCommand(command, options)) as typeof useAtomCommand);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  using _restore = {
    [Symbol.dispose]: () => {
      vi.mocked(useAtomCommand).mockReset();
      vi.mocked(useEnvironmentScope).mockReset();
      vi.mocked(readEnvironmentScope).mockReset();
    },
  };
  using confirm = vi.spyOn(readLocalApi()!.dialogs, "confirm").mockResolvedValueOnce(false);
  using toast = vi.spyOn(toastManager, "add");
  await using screen = await render(sidebar());

  const card = screen.getByTestId("sidebar-inbox-approval");
  // One button per option, ahead of the way to DingTalk.
  expect(
    card
      .getByRole("button")
      .all()
      .map((button) => button.element().textContent),
  ).toEqual(["Approve after lunch", "Test server first", "Decide in DingTalk"]);
  // Cancelling the confirm sends nothing.
  await press(card.getByRole("button", { name: "Approve after lunch" }));
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(confirm.mock.calls[0]?.[0]).toContain('Pick "Approve after lunch"?');
  expect(decide).not.toHaveBeenCalled();

  confirm.mockResolvedValueOnce(true);
  await press(card.getByRole("button", { name: "Approve after lunch" }));
  await vi.waitFor(() =>
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { cardId: "card-3868", inboxId: 3868, decisionKey: "a" },
    }),
  );
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "success", title: 'Recorded "Approve after lunch".' }),
    ),
  );

  // DingTalk was first: the user is told, and nothing else happens.
  decide.mockResolvedValueOnce(AsyncResult.success({ outcome: "already_handled" }));
  confirm.mockResolvedValueOnce(true);
  await press(card.getByRole("button", { name: "Test server first" }));
  await vi.waitFor(() =>
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "error",
        title: "This card was already decided, expired or replaced.",
      }),
    ),
  );
});

it("omits the waiting header when nothing waits, including while searching", async () => {
  using _setup = setup({ threads: [ownerIdle, background], snapshot: null });
  await using screen = await render(sidebar());

  const header = screen.getByTestId("sidebar-attention-header");
  await expect.element(screen.getByTestId("sidebar-owner-header")).toBeVisible();
  await expect.element(header).not.toBeInTheDocument();

  await userEvent.type(screen.getByRole("combobox", { name: "Search threads" }), "digest");
  await expect.element(header).not.toBeInTheDocument();
  await expect.element(screen.getByText("Scheduled digest")).toBeInTheDocument();
});

it("warns when the center never answered instead of claiming the inbox is empty", async () => {
  using _setup = setup({
    threads: [ownerIdle],
    snapshot: snapshot({
      approvalCards: [],
      decisionRequests: [],
      approvalSync: { configured: true, failing: true, syncedAt: null },
    }),
  });
  await using screen = await render(sidebar());
  await expect
    .element(screen.getByTestId("sidebar-inbox-center-sync"))
    .toMatchTextContent("Center unavailable");
  await expect.element(screen.getByTestId("sidebar-attention-header")).not.toBeInTheDocument();
});

it.each([{ unifiedInbox: false }, { oldServer: true }])(
  "keeps Needs attention for %o",
  async (options) => {
    using _setup = setup(options);
    await using screen = await render(sidebar());

    // Every thread that wants a look is back on the shelf, unread background runs included.
    await expect
      .element(screen.getByTestId("sidebar-attention-header"))
      .toMatchTextContent("Needs attention4");
    expect(rowsUnder(screen.container, "attention").toSorted()).toEqual(
      [keyOf(pinnedWaiting), keyOf(answered), keyOf(background), keyOf(failed)].toSorted(),
    );
    // Owners keep their shelf, as before the unified inbox.
    expect(rowsUnder(screen.container, "owner")).toContain(keyOf(ownerWaiting));
    await expect.element(screen.getByTestId("sidebar-inbox-decision")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("sidebar-inbox-answered")).not.toBeInTheDocument();
    expect(rowOf(screen.container, answered)?.textContent).not.toContain("Answered");
  },
);
