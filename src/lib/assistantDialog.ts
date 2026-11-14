/**
 * What the Telegram dialog shows, as pure functions over the assistant's
 * snapshot, so the choices are tested without a window.
 *
 * The chat with the main agent works without a phone: a message typed in Keel
 * is answered in Keel. Pairing a phone adds Telegram on top, so the chat is
 * the dialog's usual face and setup is a step the user opens.
 */

import type { AssistantSnapshot } from "./assistant.ts";

type Pairing = Pick<AssistantSnapshot, "tokenSet" | "owner" | "pairingCode">;

/** A bot is connected and a phone paired to it. */
export function phonePaired(snapshot: Pick<AssistantSnapshot, "tokenSet" | "owner"> | null): boolean {
  return Boolean(snapshot?.tokenSet && snapshot.owner);
}

export type DialogFace = "loading" | "setup" | "chat";

/**
 * Which face the dialog shows. `setup` is what the user last chose this time
 * the dialog was open, or `null` before they chose: then setup shows only
 * while a pairing code is waiting to be used, and the chat otherwise.
 */
export function dialogFace(snapshot: Pairing | null, setup: boolean | null): DialogFace {
  if (!snapshot) return "loading";
  if (phonePaired(snapshot)) return "chat";
  return (setup ?? (snapshot.tokenSet && snapshot.pairingCode !== null)) ? "setup" : "chat";
}
