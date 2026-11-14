import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chordName,
  chromeKeyGoesToTerminal,
  isAppModalOpen,
  isBrowserChromeKey,
  isLocalKey,
  isShortcutChord,
  isTerminalTarget,
  isWindowManagementAction,
  nativeReloadGuard,
  pausedByOverview,
  radixDialogOpen,
  shouldIgnoreAppShortcut,
  zoomStep,
  type ShortcutEvent,
} from "./appShortcuts.ts";

/** What a US layout types on these keys, unshifted and shifted. */
const US: Record<string, [string, string]> = {
  Equal: ["=", "+"],
  Minus: ["-", "_"],
  Digit0: ["0", ")"],
  Digit1: ["1", "!"],
  KeyR: ["r", "R"],
};

function key(
  code: string,
  mods: Partial<Omit<ShortcutEvent, "code"> & { key: string }> = {},
): ShortcutEvent & { key: string } {
  const typed = US[code]?.[mods.shiftKey ? 1 : 0] ?? code;
  return {
    code,
    key: typed,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    ...mods,
  };
}

/** A keydown on a given layout: the physical key, and the character it types. */
function on(code: string, typed: string, mods: Partial<Omit<ShortcutEvent, "code">> = {}) {
  return key(code, { ctrlKey: true, ...mods, key: typed });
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
    // Ctrl+) on a US layout is no zoom chord.
    assert.equal(zoomStep(key("Digit0", { ctrlKey: true, shiftKey: true })), null);
  });

  it("follows the character on a Spanish layout", () => {
    // "+" sits right of "P", "-" where US has "/", and "=" is Shift+0.
    assert.equal(zoomStep(on("BracketRight", "+")), 1);
    assert.equal(zoomStep(on("Digit0", "=", { shiftKey: true })), 1);
    assert.equal(zoomStep(on("Slash", "-")), -1);
    assert.equal(zoomStep(on("Slash", "_", { shiftKey: true })), -1);
    assert.equal(zoomStep(on("Digit0", "0")), 0);
    // The keys where US has "=" and "-" type "¡" and "'" here: no zoom.
    assert.equal(zoomStep(on("Equal", "¡")), null);
    assert.equal(zoomStep(on("Minus", "'")), null);
    assert.equal(zoomStep(on("BracketRight", "*", { shiftKey: true })), null);
    // AltGr with "+" types "]".
    assert.equal(zoomStep(on("BracketRight", "]", { altKey: true })), null);
  });

  it("follows the character on German and French layouts too", () => {
    assert.equal(zoomStep(on("BracketRight", "+")), 1);
    assert.equal(zoomStep(on("Digit0", "}", { altKey: true })), null);
    // French: "=" and "+" on one key, 0 is Shift+à.
    assert.equal(zoomStep(on("Equal", "=")), 1);
    assert.equal(zoomStep(on("Equal", "+", { shiftKey: true })), 1);
    assert.equal(zoomStep(on("Digit0", "0", { shiftKey: true })), 0);
    assert.equal(zoomStep(on("Digit0", "à")), null);
  });

  it("leaves the digit row's 1 to 9 to the deck chords whatever they type", () => {
    // French types "-" on 6 and "_" on 8; Ctrl+6 is still deck 6.
    assert.equal(zoomStep(on("Digit6", "-")), null);
    assert.equal(zoomStep(on("Digit8", "_")), null);
    assert.equal(isBrowserChromeKey(on("Digit6", "-")), false);
  });

  it("reads the numpad by its keys, but lets Ctrl+Insert copy", () => {
    assert.equal(zoomStep(on("NumpadAdd", "+")), 1);
    assert.equal(zoomStep(on("NumpadSubtract", "-")), -1);
    assert.equal(zoomStep(on("Numpad0", "0")), 0);
    // Num Lock off: the numpad's 0 is Insert.
    assert.equal(zoomStep(on("Numpad0", "Insert")), null);
  });

  it("catches every zoom chord as a browser key, so the page itself never zooms", () => {
    for (const chord of [
      on("BracketRight", "+"),
      on("Slash", "-"),
      on("Digit0", "=", { shiftKey: true }),
      on("Equal", "="),
      on("Minus", "_", { shiftKey: true }),
      on("NumpadAdd", "+"),
      on("Equal", "+", { metaKey: true, ctrlKey: false }),
    ]) {
      assert.equal(isBrowserChromeKey(chord), true, `${chord.code} ${chord.key}`);
    }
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

describe("isShortcutChord", () => {
  it("is any chord a window shortcut is bound to", () => {
    assert.equal(isShortcutChord(key("F8"), false), true);
    assert.equal(isShortcutChord(key("ArrowRight", { ctrlKey: true, altKey: true }), false), true);
    assert.equal(isShortcutChord(key("F2"), false), true);
    assert.equal(isShortcutChord(key("ContextMenu"), true), true);
  });

  it("is not a key the terminal reads", () => {
    assert.equal(isShortcutChord(key("ArrowRight"), false), false);
    assert.equal(isShortcutChord(key("KeyA"), false), false);
    assert.equal(isShortcutChord(key("ControlLeft", { ctrlKey: true }), false), false);
  });
});

describe("pausedByOverview", () => {
  it("stops pane chords acting on the deck hidden under the overview", () => {
    for (const chord of [
      key("KeyW", { ctrlKey: true }),
      key("F11"),
      key("KeyD", { ctrlKey: true, shiftKey: true }),
      key("KeyS", { ctrlKey: true, shiftKey: true }),
      key("KeyE", { ctrlKey: true, shiftKey: true }),
      key("ArrowLeft", { ctrlKey: true, shiftKey: true }),
      key("ArrowUp", { altKey: true }),
      key("Tab", { ctrlKey: true }),
      key("Tab", { ctrlKey: true, shiftKey: true }),
      key("KeyQ", { ctrlKey: true, shiftKey: true }),
      key("PageDown", { ctrlKey: true }),
      key("KeyL", { ctrlKey: true, shiftKey: true }),
      key("F2"),
    ]) {
      assert.equal(pausedByOverview(chord, false), true, chord.code);
    }
    assert.equal(pausedByOverview(key("ContextMenu"), true), true);
  });

  it("leaves the overview's own chords and the ones that leave it", () => {
    for (const chord of [
      key("KeyO", { ctrlKey: true }),
      key("Digit2", { ctrlKey: true }),
      key("KeyN", { ctrlKey: true }),
      key("F8"),
      key("F8", { shiftKey: true }),
      key("KeyP", { ctrlKey: true }),
      key("KeyB", { ctrlKey: true }),
      key("Escape"),
      key("KeyA"),
    ]) {
      assert.equal(pausedByOverview(chord, false), false, chord.code);
    }
  });
});

describe("isLocalKey", () => {
  /** An element with `data-local-keys`, inside `parent` if given. */
  function owner(keys: string | null, parent: object | null = null) {
    const node = {
      getAttribute: (name: string) => (name === "data-local-keys" ? keys : null),
      parentElement: parent
        ? { closest: (selector: string) => (selector === "[data-local-keys]" ? parent : null) }
        : null,
      closest: (selector: string) => (selector === "[data-local-keys]" && keys !== null ? node : null),
    };
    return node;
  }
  /** Something focusable inside `host`. */
  const inside = (host: object | null) =>
    ({ closest: (selector: string) => (selector === "[data-local-keys]" ? host : null) }) as unknown as EventTarget;

  it("leaves the diff view's Alt+↑/↓ to it", () => {
    const diff = inside(owner("Alt+ArrowUp Alt+ArrowDown F7"));
    assert.equal(isLocalKey(key("ArrowDown", { altKey: true }), diff), true);
    assert.equal(isLocalKey(key("ArrowUp", { altKey: true }), diff), true);
    assert.equal(isLocalKey(key("F7"), diff), true);
    // Its other keys, and other chords on the same keys, are the window's.
    assert.equal(isLocalKey(key("ArrowLeft", { altKey: true }), diff), false);
    assert.equal(isLocalKey(key("ArrowDown", { altKey: true, ctrlKey: true }), diff), false);
    assert.equal(isLocalKey(key("ArrowDown"), diff), false);
  });

  it("is nothing from a terminal or the chrome", () => {
    assert.equal(isLocalKey(key("ArrowDown", { altKey: true }), inside(null)), false);
    assert.equal(isLocalKey(key("ArrowDown", { altKey: true }), null), false);
    assert.equal(isLocalKey(key("ArrowDown", { altKey: true }), {} as EventTarget), false);
  });

  it("looks past the nearest owner to the ones around it", () => {
    const outer = owner("Alt+ArrowUp");
    const inner = owner("F7", outer);
    assert.equal(isLocalKey(key("ArrowUp", { altKey: true }), inside(inner)), true);
    assert.equal(isLocalKey(key("ArrowDown", { altKey: true }), inside(inner)), false);
  });

  it("names chords the way the attribute lists them", () => {
    assert.equal(chordName(key("KeyA", { ctrlKey: true, shiftKey: true })), "Ctrl+Shift+KeyA");
    assert.equal(chordName(key("ArrowUp", { altKey: true })), "Alt+ArrowUp");
    assert.equal(chordName(key("F7", { shiftKey: true })), "Shift+F7");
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
