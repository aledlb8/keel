/**
 * What a terminal's menu Paste takes from the clipboard: its text, or — when
 * it holds only an image, a screenshot — the image, to be saved as a file and
 * its path pasted. That is the choice Ctrl+V makes (`pasteImage` in
 * `TerminalSurface`); the menu used to read text alone, and with only an image
 * on the clipboard it did nothing at all.
 *
 * Ctrl+V gets a paste event that carries the clipboard. The menu has none and
 * reads the clipboard itself; where the full read is refused it falls back to
 * the text, as before.
 */

import { isImageType } from "./terminalLinks.ts";

export type ClipboardPaste = { text: string } | { files: File[] } | null;

interface ClipboardEntry {
  readonly types: readonly string[];
  getType(type: string): Promise<Blob>;
}

/** Enough of `navigator.clipboard`. */
export interface ClipboardSource {
  read?: () => Promise<readonly ClipboardEntry[]>;
  readText: () => Promise<string>;
}

/** Text first, as Ctrl+V; images only when there is no text. */
export async function readClipboardPaste(clipboard: ClipboardSource): Promise<ClipboardPaste> {
  if (clipboard.read) {
    try {
      const entries = await clipboard.read();
      for (const entry of entries) {
        if (!entry.types.includes("text/plain")) continue;
        const text = await (await entry.getType("text/plain")).text();
        if (text) return { text };
      }
      const files: File[] = [];
      for (const entry of entries) {
        const type = entry.types.find(isImageType);
        if (!type) continue;
        const blob = await entry.getType(type);
        files.push(new File([blob], `image.${type.split("/")[1] ?? "png"}`, { type }));
      }
      return files.length > 0 ? { files } : null;
    } catch {
      // Refused or unsupported: the text alone, as the menu always read.
    }
  }
  const text = await clipboard.readText().catch(() => "");
  return text ? { text } : null;
}
