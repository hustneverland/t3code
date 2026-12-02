import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

export interface ElectronMenuPosition {
  readonly x: number;
  readonly y: number;
}

export interface ElectronMenuContextInput {
  readonly window: Electron.BrowserWindow;
  readonly items: readonly ContextMenuItem[];
  readonly position: Option.Option<ElectronMenuPosition>;
  readonly source: Option.Option<ContextMenuSource>;
}

export interface ElectronMenuTemplateInput {
  readonly window: Electron.BrowserWindow;
  readonly template: readonly Electron.MenuItemConstructorOptions[];
  readonly frame?: Electron.WebFrameMain;
  readonly source: Option.Option<NonNullable<Electron.PopupOptions["sourceType"]>>;
}

const ElectronMenuOperation = Schema.Literals([
  "set-application-menu",
  "popup-template",
  "show-context-menu",
]);

export class ElectronMenuOperationError extends Schema.TaggedError<ElectronMenuOperationError>()(
  "ElectronMenuOperationError",
  {
    operation: ElectronMenuOperation,
    platform: Schema.String,
    windowId: Schema.NullOr(Schema.Number),
    itemCount: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const window = this.windowId === null ? "" : ` for window ${this.windowId}`;
    return `Electron menu operation ${JSON.stringify(this.operation)} failed${window} with ${this.itemCount} items on ${this.platform}.`;
  }
}

export class ElectronMenu extends Context.Service<
  ElectronMenu,
  {
    readonly setApplicationMenu: (
      template: readonly Electron.MenuItemConstructorOptions[],
    ) => Effect.Effect<void>;
    readonly pasteAndMatchStyle: Effect.Effect<void>;
    readonly showContextMenu: (
      input: ElectronMenuContextInput,
    ) => Effect.Effect<Option.Option<string>>;
    readonly popupTemplate: (input: ElectronMenuTemplateInput) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronMenu") {}

// A native menu grows as wide as its longest label, so a long title must not set the width.
// East Asian glyphs take about two Latin columns.
const HEADING_COLUMNS = 44;

function truncateHeading(label: string): string {
  let columns = 0;
  let end = 0;
  for (const glyph of label) {
    columns += (glyph.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
    if (columns > HEADING_COLUMNS) return `${label.slice(0, end).trimEnd()}…`;
    end += glyph.length;
  }
  return label;
}

// The renderer names icons after its own SVG set; macOS menus draw the matching SF Symbol.
const MENU_SYMBOLS: Readonly<Record<string, string>> = {
  archive: "archivebox",
  "circle-check": "checkmark.circle",
  clock: "clock",
  copy: "doc.on.doc",
  ellipsis: "ellipsis.circle",
  folder: "folder",
  "folder-plus": "folder.badge.plus",
  "folder-tree": "line.3.horizontal.decrease",
  "git-branch": "arrow.triangle.branch",
  hash: "number",
  "mail-open": "envelope.badge",
  "message-square": "bubble.left",
  "message-square-plus": "plus.bubble",
  pencil: "pencil",
  pin: "pin",
  "pin-off": "pin.slash",
  "refresh-cw": "arrow.clockwise",
  settings: "gearshape",
  "text-search": "text.magnifyingglass",
  timer: "timer",
  trash: "trash",
  "user-plus": "person.badge.plus",
};

function normalizeContextMenuItems(source: readonly ContextMenuItem[]): ContextMenuItem[] {
  const normalizedItems: ContextMenuItem[] = [];

  for (const sourceItem of source) {
    if (typeof sourceItem.id !== "string" || typeof sourceItem.label !== "string") {
      continue;
    }

    const hasDetail = typeof sourceItem.detail === "string" && sourceItem.detail.length > 0;
    if (sourceItem.header === true) {
      normalizedItems.push({
        id: sourceItem.id,
        label: truncateHeading(
          hasDetail ? `${sourceItem.label} · ${sourceItem.detail}` : sourceItem.label,
        ),
        header: true,
      });
      continue;
    }

    const normalizedItem: ContextMenuItem = {
      id: sourceItem.id,
      label: hasDetail ? `${sourceItem.label} (${sourceItem.detail})` : sourceItem.label,
      destructive: sourceItem.destructive === true,
      disabled: sourceItem.disabled === true,
      ...(sourceItem.separatorBefore === true ? { separatorBefore: true } : {}),
      ...(typeof sourceItem.checked === "boolean" ? { checked: sourceItem.checked } : {}),
      ...(typeof sourceItem.icon === "string" ? { icon: sourceItem.icon } : {}),
      ...(typeof sourceItem.iconImage === "string" ? { iconImage: sourceItem.iconImage } : {}),
    };

    if (sourceItem.children) {
      const normalizedChildren = normalizeContextMenuItems(sourceItem.children);
      if (normalizedChildren.length === 0) {
        continue;
      }
      normalizedItem.children = normalizedChildren;
    }

    normalizedItems.push(normalizedItem);
  }

  return normalizedItems;
}

// popup() takes window points; renderer CSS coordinates must account for page zoom.
const normalizePosition = (
  position: Option.Option<ElectronMenuPosition>,
  zoomFactor: number,
): Option.Option<ElectronMenuPosition> =>
  Option.filter(
    position,
    ({ x, y }) =>
      Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && Number.isFinite(zoomFactor),
  ).pipe(
    Option.map(({ x, y }) => ({ x: Math.floor(x * zoomFactor), y: Math.floor(y * zoomFactor) })),
  );

// Renderer icons are 32px PNGs; a 2x representation keeps them 16pt and sharp on Retina.
function menuIconImage(dataUrl: string): Option.Option<Electron.NativeImage> {
  try {
    const image = Electron.nativeImage.createEmpty();
    image.addRepresentation({ scaleFactor: 2, dataURL: dataUrl });
    return image.isEmpty() ? Option.none() : Option.some(image);
  } catch {
    return Option.none();
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const menuSymbolCache = new Map<string, Option.Option<Electron.NativeImage>>();

  const getMenuSymbol = (icon: string): Option.Option<Electron.NativeImage> => {
    const symbol = MENU_SYMBOLS[icon];
    if (platform !== "darwin" || symbol === undefined) {
      return Option.none();
    }
    const cached = menuSymbolCache.get(symbol);
    if (cached !== undefined) {
      return cached;
    }

    let image: Option.Option<Electron.NativeImage>;
    try {
      const created = Electron.nativeImage.createMenuSymbol(symbol);
      image = created.isEmpty() ? Option.none() : Option.some(created);
    } catch {
      image = Option.none();
    }
    menuSymbolCache.set(symbol, image);
    return image;
  };

  const buildTemplate = (
    entries: readonly ContextMenuItem[],
    complete: (selectedItemId: Option.Option<string>) => void,
  ): Electron.MenuItemConstructorOptions[] => {
    const template: Electron.MenuItemConstructorOptions[] = [];
    let hasInsertedDestructiveSeparator = false;
    let sectionStartedByExplicitSeparator = false;
    const appendSeparator = () => {
      const previous = template.at(-1)?.type;
      // A section header already sets its group apart.
      if (template.length === 0 || previous === "separator" || previous === "header") return;
      template.push({ type: "separator" });
    };

    for (const item of entries) {
      if (item.header) {
        appendSeparator();
        // Section headers need macOS 14; elsewhere a disabled row still names the target.
        template.push({
          ...(platform === "darwin" ? { type: "header" as const } : {}),
          label: item.label.replaceAll("&", "&&"),
          enabled: false,
        });
        continue;
      }
      if (item.separatorBefore) {
        appendSeparator();
        sectionStartedByExplicitSeparator = true;
      }
      if (
        item.destructive &&
        !hasInsertedDestructiveSeparator &&
        !sectionStartedByExplicitSeparator &&
        template.length > 0
      ) {
        appendSeparator();
        hasInsertedDestructiveSeparator = true;
      }

      const itemOption: Electron.MenuItemConstructorOptions = {
        // Electron reads a single & as a mnemonic marker and drops it.
        label: item.label.replaceAll("&", "&&"),
        enabled: !item.disabled,
        ...(typeof item.checked === "boolean" ? { type: "checkbox", checked: item.checked } : {}),
      };
      if (item.children && item.children.length > 0) {
        itemOption.submenu = buildTemplate(item.children, complete);
      } else {
        itemOption.click = () => complete(Option.some(item.id));
      }
      if (item.iconImage !== undefined) {
        const image = menuIconImage(item.iconImage);
        if (Option.isSome(image)) {
          itemOption.icon = image.value;
        }
      }
      const symbol =
        item.destructive && (!item.children || item.children.length === 0)
          ? getMenuSymbol("trash")
          : item.iconImage === undefined && item.icon !== undefined
            ? getMenuSymbol(item.icon)
            : Option.none();
      if (Option.isSome(symbol)) {
        itemOption.icon = symbol.value;
      }

      template.push(itemOption);
    }

    return template;
  };

  return ElectronMenu.of({
    pasteAndMatchStyle: Effect.sync(() => {
      const focused = Electron.webContents.getFocusedWebContents();
      // A mounted guest can report focus while the host owns the focused frame.
      const target = focused?.hostWebContents ?? focused;
      if (target && !target.isDestroyed()) {
        target.pasteAndMatchStyle();
      }
    }),
    setApplicationMenu: Effect.fn("ElectronMenu.setApplicationMenu")(function (template) {
      return Effect.try({
        try: () => {
          Electron.Menu.setApplicationMenu(Electron.Menu.buildFromTemplate([...template]));
        },
        catch: (cause) =>
          new ElectronMenuOperationError({
            operation: "set-application-menu",
            platform,
            windowId: null,
            itemCount: template.length,
            cause,
          }),
      }).pipe(Effect.orDie);
    }),
    popupTemplate: Effect.fn("ElectronMenu.popupTemplate")(function (input) {
      return input.template.length === 0
        ? Effect.void
        : Effect.try({
            try: () =>
              Electron.Menu.buildFromTemplate([...input.template]).popup({
                window: input.window,
                ...(input.frame ? { frame: input.frame } : {}),
                ...(Option.isSome(input.source) ? { sourceType: input.source.value } : {}),
              }),
            catch: (cause) =>
              new ElectronMenuOperationError({
                operation: "popup-template",
                platform,
                windowId: input.window.id,
                itemCount: input.template.length,
                cause,
              }),
          }).pipe(Effect.orDie);
    }),
    showContextMenu: Effect.fn("ElectronMenu.showContextMenu")(function (input) {
      return Effect.callback<Option.Option<string>>((resume) => {
        const normalizedItems = normalizeContextMenuItems(input.items);
        if (normalizedItems.length === 0) {
          resume(Effect.succeedNone);
          return;
        }

        let completed = false;
        const complete = (selectedItemId: Option.Option<string>) => {
          if (completed) {
            return;
          }
          completed = true;
          resume(Effect.succeed(selectedItemId));
        };

        try {
          const menu = Electron.Menu.buildFromTemplate(buildTemplate(normalizedItems, complete));
          const popupPosition = normalizePosition(
            input.position,
            input.window.webContents.getZoomFactor(),
          );
          const popupOptions = Option.match(popupPosition, {
            onNone: (): Electron.PopupOptions => ({
              window: input.window,
              callback: () => complete(Option.none()),
            }),
            onSome: (position): Electron.PopupOptions => ({
              window: input.window,
              x: position.x,
              y: position.y,
              callback: () => complete(Option.none()),
            }),
          });
          menu.popup(
            Option.isSome(input.source)
              ? { ...popupOptions, sourceType: input.source.value }
              : popupOptions,
          );
        } catch (cause) {
          if (completed) {
            return;
          }
          completed = true;
          resume(
            Effect.die(
              new ElectronMenuOperationError({
                operation: "show-context-menu",
                platform,
                windowId: input.window.id,
                itemCount: normalizedItems.length,
                cause,
              }),
            ),
          );
        }
      });
    }),
  });
});

export const layer = Layer.effect(ElectronMenu, make);
