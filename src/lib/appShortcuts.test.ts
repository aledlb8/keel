import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chromeKeyGoesToTerminal,
  isAppModalOpen,
  isBrowserChromeKey,
  isTerminalTarget,
  isWindowManagementAction,
  nativeReloadGuard,
  radixDialogOpen,
  shouldIgnoreAppShortcut,
  zoomStep,
  type ShortcutEvent,
} from "./appShortcuts.ts";

function key(
  code: string,
  mods: Partial<Omit<ShortcutEvent, "code">> = {},
): ShortcutEvent {
  return {
    code,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    ...mods,
  };
}

describe("isBrowserChromeKey", () => {
  it("treats F5 and Ctrl+F5 as reload", () => {
    assert.equal(isBrowserChromeKey(key("F5")), true);
    assert.equal(isBrowserChromeKey(key("F5", { ctrlKey: true })), true);
    assert.equal(
      isBrowserChromeKey(key("F5", { ctrlKey: true, shiftKey: true })),
      true,
    );
  });

  it("treats Ctrl+R and Ctrl+Shift+R as reload", () => {
    assert.equal(isBrowserChromeKey(key("KeyR", { ctrlKey: true })), true);
    assert.equal(
      isBrowserChromeKey(key("KeyR", { ctrlKey: true, shiftKey: true })),
      true,
    );
    assert.equal(isBrowserChromeKey(key("KeyR")), false);
  });

  it("treats Ctrl+plus/minus/0 as zoom", () => {
    assert.equal(isBrowserChromeKey(key("Equal", { ctrlKey: true })), true);
    assert.equal(isBrowserChromeKey(key("Minus", { ctrlKey: true })), true);
    assert.equal(isBrowserChromeKey(key("Digit0", { ctrlKey: true })), true);
    assert.equal(
      isBrowserChromeKey(key("Equal", { ctrlKey: true, shiftKey: true })),
      true,
    );
    assert.equal(isBrowserChromeKey(key("Equal")), false);
    assert.equal(isBrowserChromeKey(key("Digit0")), false);
  });

  it("treats the numpad's plus, minus and 0 as zoom too", () => {
    assert.equal(isBrowserChromeKey(key("NumpadAdd", { ctrlKey: true })), true);
    assert.equal(isBrowserChromeKey(key("NumpadSubtract", { ctrlKey: true })), true);
    assert.equal(isBrowserChromeKey(key("Numpad0", { ctrlKey: true })), true);
    assert.equal(isBrowserChromeKey(key("NumpadAdd")), false);
  });

  it("leaves AltGr chords on the zoom keys to type their character", () => {
    assert.equal(isBrowserChromeKey(key("Digit0", { ctrlKey: true, altKey: true })), false);
    assert.equal(isBrowserChromeKey(key("Minus", { ctrlKey: true, altKey: true })), false);
    // A reload is a reload whatever else is held.
    assert.equal(isBrowserChromeKey(key("KeyR", { ctrlKey: true, altKey: true })), true);
  });

  it("treats Cmd as the accelerator so macOS WebKit is covered too", () => {
    assert.equal(isBrowserChromeKey(key("KeyR", { metaKey: true })), true);
    assert.equal(isBrowserChromeKey(key("Equal", { metaKey: true })), true);
    assert.equal(isBrowserChromeKey(key("Digit0", { metaKey: true })), true);
  });

  it("leaves ordinary app and terminal chords alone", () => {
    assert.equal(isBrowserChromeKey(key("KeyW", { ctrlKey: true })), false);
    assert.equal(isBrowserChromeKey(key("KeyT", { ctrlKey: true })), false);
    assert.equal(
      isBrowserChromeKey(key("KeyF", { ctrlKey: true, shiftKey: true })),
      false,
    );
    assert.equal(isBrowserChromeKey(key("KeyN", { ctrlKey: true })), false);
    assert.equal(isBrowserChromeKey(key("Tab", { ctrlKey: true })), false);
  });
});

describe("zoomStep", () => {
  it("sizes the terminal text up, down and back with the browser's zoom chords", () => {
    assert.equal(zoomStep(key("Equal", { ctrlKey: true })), 1);
    assert.equal(zoomStep(key("Equal", { ctrlKey: true, shiftKey: true })), 1);
    assert.equal(zoomStep(key("NumpadAdd", { ctrlKey: true })), 1);
    assert.equal(zoomStep(key("Minus", { ctrlKey: true })), -1);
    assert.equal(zoomStep(key("NumpadSubtract", { ctrlKey: true })), -1);
    assert.equal(zoomStep(key("Digit0", { ctrlKey: true })), 0);
    assert.equal(zoomStep(key("Numpad0", { ctrlKey: true })), 0);
  });

  it("is nothing without Ctrl, with AltGr, or on another key", () => {
    assert.equal(zoomStep(key("Equal")), null);
    assert.equal(zoomStep(key("Digit0", { ctrlKey: true, altKey: true })), null);
    assert.equal(zoomStep(key("KeyR", { ctrlKey: true })), null);
    assert.equal(zoomStep(key("Digit1", { ctrlKey: true })), null);
  });
});

describe("chromeKeyGoesToTerminal", () => {
  const guarded = { terminal: true, nativeGuard: true };

  it("lets Ctrl+R reach a terminal where it cannot reload", () => {
    assert.equal(chromeKeyGoesToTerminal(key("KeyR", { ctrlKey: true }), guarded), true);
  });

  it("keeps blocking it outside a terminal and without the native guard", () => {
    const chord = key("KeyR", { ctrlKey: true });
    assert.equal(chromeKeyGoesToTerminal(chord, { terminal: false, nativeGuard: true }), false);
    assert.equal(chromeKeyGoesToTerminal(chord, { terminal: true, nativeGuard: false }), false);
  });

  it("keeps blocking the hard reload, Cmd+R, F5 and zoom even in a terminal", () => {
    for (const chord of [
      key("KeyR", { ctrlKey: true, shiftKey: true }),
      key("KeyR", { metaKey: true }),
      key("KeyR", { ctrlKey: true, altKey: true }),
      key("F5"),
      key("Equal", { ctrlKey: true }),
      key("Digit0", { ctrlKey: true }),
    ]) {
      assert.equal(chromeKeyGoesToTerminal(chord, guarded), false, chord.code);
    }
  });
});

describe("nativeReloadGuard", () => {
  it("holds on WebView2 on Windows only", () => {
    assert.equal(
      nativeReloadGuard("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0"),
      true,
    );
    assert.equal(nativeReloadGuard("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"), false);
    assert.equal(nativeReloadGuard("Mozilla/5.0 (X11; Linux x86_64)"), false);
  });
});

describe("isTerminalTarget", () => {
  it("is xterm's helper textarea and nothing else", () => {
    const xterm = {
      classList: { contains: (name: string) => name === "xterm-helper-textarea" },
    } as unknown as EventTarget;
    const field = { classList: { contains: () => false } } as unknown as EventTarget;
    assert.equal(isTerminalTarget(xterm), true);
    assert.equal(isTerminalTarget(field), false);
    assert.equal(isTerminalTarget({} as EventTarget), false);
    assert.equal(isTerminalTarget(null), false);
  });
});

describe("shouldIgnoreAppShortcut", () => {
  it("ignores auto-repeat so holding Ctrl+W cannot drain panes", () => {
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyW", { ctrlKey: true, repeat: true }), {
        modalOpen: false,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyW", { ctrlKey: true }), {
        modalOpen: false,
        repeat: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyW", { ctrlKey: true }), {
        modalOpen: false,
      }),
      false,
    );
  });

  it("blocks close, split, jump, move and new-deck while a modal is open", () => {
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyW", { ctrlKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyD", { ctrlKey: true, shiftKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyS", { ctrlKey: true, shiftKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyN", { ctrlKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(
        key("ArrowLeft", { ctrlKey: true, shiftKey: true }),
        { modalOpen: true },
      ),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("Digit2", { ctrlKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("Tab", { ctrlKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyP", { ctrlKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyT", { ctrlKey: true }), {
        modalOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyO", { ctrlKey: true }), {
        modalOpen: true,
      }),
      true,
    );
  });

  it("still allows find in files and view chords behind a dialog", () => {
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyF", { ctrlKey: true, shiftKey: true }), {
        modalOpen: true,
      }),
      false,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyB", { ctrlKey: true }), {
        modalOpen: true,
      }),
      false,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("F10"), { modalOpen: true }),
      false,
    );
  });

  it("does not block window-management when nothing modal is open", () => {
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyW", { ctrlKey: true }), {
        modalOpen: false,
      }),
      false,
    );
    assert.equal(
      shouldIgnoreAppShortcut(key("KeyD", { ctrlKey: true, shiftKey: true }), {
        modalOpen: false,
      }),
      false,
    );
  });

  it("repeat wins even when the chord is find in files", () => {
    assert.equal(
      shouldIgnoreAppShortcut(
        key("KeyF", { ctrlKey: true, shiftKey: true, repeat: true }),
        { modalOpen: false },
      ),
      true,
    );
  });
});

describe("isWindowManagementAction", () => {
  it("names the destructive pane/deck chords and not find-in-files", () => {
    assert.equal(isWindowManagementAction("closePane"), true);
    assert.equal(isWindowManagementAction("splitRight"), true);
    assert.equal(isWindowManagementAction("splitDown"), true);
    assert.equal(isWindowManagementAction("movePane"), true);
    assert.equal(isWindowManagementAction("newDeck"), true);
    assert.equal(isWindowManagementAction("findInFiles"), false);
    assert.equal(isWindowManagementAction("toggleSidebar"), false);
    assert.equal(isWindowManagementAction("menuBar"), false);
  });
});

describe("isAppModalOpen", () => {
  it("is true for any listed overlay", () => {
    assert.equal(isAppModalOpen({}), false);
    assert.equal(isAppModalOpen({ radixDialog: true }), true);
    assert.equal(isAppModalOpen({ agentSettings: true }), true);
    assert.equal(isAppModalOpen({ vpnDialog: true }), true);
    assert.equal(isAppModalOpen({ launcher: true }), true);
    assert.equal(isAppModalOpen({ switcher: true }), true);
    assert.equal(isAppModalOpen({ restoreFailed: true }), true);
    assert.equal(isAppModalOpen({ shortcuts: true }), true);
  });
});

describe("radixDialogOpen", () => {
  it("looks for an open Radix dialog", () => {
    assert.equal(
      radixDialogOpen({
        querySelector: (sel) =>
          sel === '[role="dialog"][data-state="open"]' ? {} : null,
      }),
      true,
    );
    assert.equal(
      radixDialogOpen({ querySelector: () => null }),
      false,
    );
  });
});
