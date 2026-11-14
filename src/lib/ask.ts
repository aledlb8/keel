/**
 * Ask before something that cannot be undone.
 *
 * `window.confirm` cannot be trusted here: Tauri's dialog plugin replaces it
 * with an async function, so it returns a promise — always truthy — and every
 * "are you sure?" written as `if (window.confirm(...))` went ahead without
 * asking. This asks in Keel's own dialog (`AskHost`, which every window mounts)
 * and resolves to the answer.
 *
 * Where no dialog is mounted (the tests), it falls back to `window.confirm`
 * and awaits whatever that returns. In the app that fallback is the plugin's,
 * which Keel is not allowed to call, so it fails — and a question nobody could
 * be asked is said out loud rather than taken as a quiet "no". A window that
 * forgot to mount the dialog once made Ctrl+W on a busy pane do nothing at all,
 * with no word as to why.
 */

import { toast } from "sonner";

export interface AskOptions {
  title?: string;
  /** The button that goes ahead. */
  confirm?: string;
  /** Paint the go-ahead button as destructive. */
  destructive?: boolean;
}

type Asker = (message: string, options: AskOptions) => Promise<boolean>;

let asker: Asker | null = null;

/** Mount the dialog that answers `ask`; null unmounts it. */
export function setAsker(next: Asker | null): void {
  asker = next;
}

/** Nothing could ask: nothing goes ahead, and the person is told so. */
function unasked(message: string, options: AskOptions, error: unknown): false {
  console.error("Keel had no dialog to ask in:", options.title ?? "", message, error);
  toast.error("Couldn't ask first, so nothing changed", {
    description: options.title ? `${options.title} ${message}` : message,
  });
  return false;
}

export async function ask(message: string, options: AskOptions = {}): Promise<boolean> {
  if (asker) return asker(message, options);
  const fallback = (globalThis as { window?: { confirm?: (text: string) => unknown } }).window
    ?.confirm;
  if (!fallback) return unasked(message, options, null);
  try {
    return (await fallback(message)) === true;
  } catch (error) {
    return unasked(message, options, error);
  }
}
