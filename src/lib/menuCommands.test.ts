import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { flattenMenu, mergeCommands, plainLabel, type MenuNode } from "./menuCommands.ts";

const ran: string[] = [];
const run = (name: string) => () => {
  ran.push(name);
};

const PANE: MenuNode<string, string>[] = [
  { kind: "item", label: "Rename", icon: "pencil", shortcut: "F2", onSelect: run("rename") },
  { kind: "separator" },
  { kind: "item", label: "Split right", shortcut: "Ctrl+Shift+D", onSelect: run("split") },
  {
    kind: "sub",
    label: "Move to deck",
    icon: "layers",
    entries: [
      { kind: "item", label: "2 · Reviews", onSelect: run("deck2") },
      { kind: "separator" },
      { kind: "item", label: "New deck", icon: "plus", onSelect: run("newDeck") },
    ],
  },
  {
    kind: "sub",
    label: "Hand off to",
    disabled: true,
    entries: [{ kind: "item", label: "Codex", onSelect: run("codex") }],
  },
  {
    kind: "sub",
    label: "Profile",
    icon: "user",
    entries: [
      {
        kind: "radio",
        value: "default",
        options: [
          { value: "default", label: "Default" },
          { value: "work", label: "Work" },
        ],
        onChange: (value) => ran.push(`profile:${value}`),
      },
    ],
  },
  {
    kind: "check",
    label: "Mute desktop notifications",
    checked: false,
    onChange: (checked) => ran.push(`mute:${checked}`),
  },
  { kind: "item", label: "Pop out", disabled: true, onSelect: run("pop") },
  {
    kind: "item",
    label: "Close terminal",
    shortcut: "Ctrl+W",
    destructive: true,
    onSelect: run("close"),
  },
];

describe("flattenMenu", () => {
  const commands = flattenMenu(PANE);

  it("keeps what can be done, and spells submenus out as a path", () => {
    assert.deepEqual(
      commands.map((command) => command.label),
      [
        "Rename",
        "Split right",
        "Move to deck › 2 · Reviews",
        "Move to deck › New deck",
        "Profile › Work",
        "Mute desktop notifications",
        "Close terminal",
      ],
    );
  });

  it("carries icons down from a submenu unless the entry has its own", () => {
    const byLabel = new Map(commands.map((command) => [command.label, command]));
    assert.equal(byLabel.get("Move to deck › 2 · Reviews")?.icon, "layers");
    assert.equal(byLabel.get("Move to deck › New deck")?.icon, "plus");
    assert.equal(byLabel.get("Profile › Work")?.icon, "user");
  });

  it("runs the menu's own action, toggling a check and picking a radio choice", () => {
    ran.length = 0;
    for (const command of commands) command.run();
    assert.deepEqual(ran, [
      "rename",
      "split",
      "deck2",
      "newDeck",
      "profile:work",
      "mute:true",
      "close",
    ]);
  });

  it("says which commands toggle, which destroy, and their shortcuts", () => {
    const mute = commands.find((command) => command.label.startsWith("Mute"));
    assert.equal(mute?.checked, false);
    const close = commands.find((command) => command.label === "Close terminal");
    assert.equal(close?.destructive, true);
    assert.equal(close?.shortcut, "Ctrl+W");
  });

  it("names a loose radio group after the label above it, or leaves it out", () => {
    const go: MenuNode[] = [
      { kind: "label", label: "Decks" },
      {
        kind: "radio",
        value: "one",
        options: [
          { value: "one", label: "Deck 1" },
          { value: "two", label: "Deck 2", shortcut: "Ctrl+2" },
        ],
        onChange: () => {},
      },
    ];
    const flat = flattenMenu(go);
    assert.deepEqual(flat.map((command) => command.label), ["Decks › Deck 2"]);
    assert.equal(flat[0]?.shortcut, "Ctrl+2");
    assert.deepEqual(flattenMenu(go, { radios: false }), []);
  });
});

describe("mergeCommands", () => {
  it("drops a general command the specific menus already have", () => {
    const pane = flattenMenu(PANE);
    const deck = flattenMenu<string, string>([
      { kind: "item", label: "Rename", shortcut: "F2", onSelect: () => {} },
    ]);
    const app = flattenMenu<string, string>([
      { kind: "item", label: "Split right", shortcut: "Ctrl+Shift+D", onSelect: () => {} },
      { kind: "item", label: "Close the focused pane", shortcut: "Ctrl+W", onSelect: () => {} },
      { kind: "item", label: "Even out every split", shortcut: "Ctrl+Shift+E", onSelect: () => {} },
      { kind: "item", label: "Rename…", onSelect: () => {} },
    ]);
    const merged = mergeCommands([
      { commands: pane },
      { commands: deck },
      { commands: app, general: true },
    ]);
    const labels = merged.map((command) => command.label);
    // Both renames stay: they rename different things.
    assert.equal(labels.filter((label) => label === "Rename").length, 2);
    assert.ok(labels.includes("Even out every split"));
    assert.ok(!labels.includes("Close the focused pane"));
    assert.ok(!labels.includes("Rename…"));
    assert.equal(labels.filter((label) => label === "Split right").length, 1);
  });

  it("compares labels without case or a trailing ellipsis", () => {
    assert.equal(plainLabel("Add terminals…"), "add terminals");
    assert.equal(plainLabel("Private VPN..."), "private vpn");
  });
});
