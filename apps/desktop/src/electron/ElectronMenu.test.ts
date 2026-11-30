import { assert, describe, it } from "@effect/vitest";
import type { ContextMenuItem } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const { menu } = vi.hoisted(() => ({
  menu: { template: [] as Electron.MenuItemConstructorOptions[] },
}));

vi.mock("electron", () => ({
  nativeImage: {
    createMenuSymbol: (symbol: string) => ({ symbol, isEmpty: () => symbol === "" }),
  },
  Menu: {
    buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => {
      menu.template = template;
      return { popup: (options: Electron.PopupOptions) => options.callback?.() };
    },
  },
}));

import * as ElectronMenu from "./ElectronMenu.ts";

describe("ElectronMenu", () => {
  it.effect("shows ampersands in labels instead of reading them as mnemonics", () =>
    Effect.gen(function* () {
      const electronMenu = yield* ElectronMenu.make;
      yield* electronMenu.showContextMenu({
        window: { webContents: { getZoomFactor: () => 1 } } as Electron.BrowserWindow,
        items: [
          { id: "filter", label: "Filter by R&D" },
          { id: "more", label: "A&B", children: [{ id: "child", label: "C && D" }] },
        ],
        position: Option.none(),
        source: Option.none(),
      });

      assert.deepEqual(
        menu.template.map((item) => item.label),
        ["Filter by R&&D", "A&&B"],
      );
      const submenu = menu.template[1]!.submenu as Electron.MenuItemConstructorOptions[];
      assert.equal(submenu[0]!.label, "C &&&& D");
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  const threadMenu: readonly ContextMenuItem[] = [
    { id: "thread-label", label: "Fix the sidebar", detail: "Mac mini", header: true },
    { id: "pin", label: "Pin", icon: "pin", separatorBefore: true },
    { id: "unknown", label: "Unknown", icon: "not-a-symbol" },
    { id: "delete", label: "Delete", icon: "trash", destructive: true, separatorBefore: true },
  ];
  const show = (items: readonly ContextMenuItem[]) =>
    Effect.gen(function* () {
      const electronMenu = yield* ElectronMenu.make;
      yield* electronMenu.showContextMenu({
        window: { webContents: { getZoomFactor: () => 1 } } as Electron.BrowserWindow,
        items,
        position: Option.none(),
        source: Option.none(),
      });
      return menu.template;
    });

  it.effect("draws a macOS section header and system symbols", () =>
    Effect.gen(function* () {
      const template = yield* show(threadMenu);
      assert.deepEqual(
        template.map((item) => [item.type, item.label, (item.icon as { symbol?: string })?.symbol]),
        [
          ["header", "Fix the sidebar · Mac mini", undefined],
          [undefined, "Pin", "pin"],
          [undefined, "Unknown", undefined],
          ["separator", undefined, undefined],
          [undefined, "Delete", "trash"],
        ],
      );

      const long = yield* show([{ id: "thread-label", label: "会话".repeat(40), header: true }]);
      assert.equal(long[0]!.label, `${"会话".repeat(11)}…`);
    }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
  );

  it.effect("names the target with a disabled row where section headers do not exist", () =>
    Effect.gen(function* () {
      const template = yield* show(threadMenu);
      assert.deepEqual(
        template.map((item) => [item.type, item.label, item.enabled, item.icon]),
        [
          [undefined, "Fix the sidebar · Mac mini", false, undefined],
          ["separator", undefined, undefined, undefined],
          [undefined, "Pin", true, undefined],
          [undefined, "Unknown", true, undefined],
          ["separator", undefined, undefined, undefined],
          [undefined, "Delete", true, undefined],
        ],
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});
