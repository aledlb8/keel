import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { activeDeck, useKeel } from "../state/store.ts";
import { listPanes } from "./tree.ts";

const state = useKeel.getState;
const shell = { agentId: null };

beforeEach(() => {
  useKeel.setState(useKeel.getInitialState());
});

function currentDeck() {
  const project = state().projects.find((item) => item.id === state().activeProjectId);
  const deck = activeDeck(project);
  assert.ok(deck);
  return deck;
}

describe("focus and a fullscreen pane", () => {
  it("cycling while fullscreen moves the fullscreen with the focus", () => {
    const project = state().addProject("C:/code/zoom");
    state().addPanes(project.id, [shell, shell, shell]);
    const [first, second, third] = listPanes(currentDeck().tree);
    assert.ok(first && second && third);
    state().focusPane(project.id, first);
    state().toggleZoom(project.id, first);

    state().cyclePane(project.id, 1);
    assert.equal(currentDeck().focused, second);
    assert.equal(currentDeck().zoomed, second);

    state().cyclePane(project.id, -1);
    assert.equal(currentDeck().focused, first);
    assert.equal(currentDeck().zoomed, first);
  });

  it("cycling without a fullscreen pane leaves the layout as it is", () => {
    const project = state().addProject("C:/code/zoom");
    state().addPanes(project.id, [shell, shell]);
    const [first, second] = listPanes(currentDeck().tree);
    assert.ok(first && second);
    state().focusPane(project.id, first);
    state().cyclePane(project.id, 1);
    assert.equal(currentDeck().focused, second);
    assert.equal(currentDeck().zoomed, null);
  });

  it("reaching for a pane hidden behind the fullscreen one shows it", () => {
    const project = state().addProject("C:/code/zoom");
    state().addPanes(project.id, [shell, shell]);
    const [first, second] = listPanes(currentDeck().tree);
    assert.ok(first && second);
    state().toggleZoom(project.id, first);
    state().focusPane(project.id, second);
    assert.equal(currentDeck().focused, second);
    assert.equal(currentDeck().zoomed, null);
  });

  it("focusing the fullscreen pane itself keeps it fullscreen", () => {
    const project = state().addProject("C:/code/zoom");
    state().addPanes(project.id, [shell, shell]);
    const [first] = listPanes(currentDeck().tree);
    assert.ok(first);
    state().toggleZoom(project.id, first);
    state().focusPane(project.id, first);
    assert.equal(currentDeck().zoomed, first);
  });
});
