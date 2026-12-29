import type { App } from "obsidian";

/**
 * Close the settings and wait until the main window is the active one.
 *
 * Obsidian can show the settings in a window of their own. While that window
 * is active, other plugins (Pane Relief, for one) can make Obsidian drop every
 * obsidian:// link, including the one that completes the sign-in.
 */
export async function closeSettings(app: App): Promise<void> {
  // `setting` is not part of the public API
  (app as App & { setting?: { close?: () => void } }).setting?.close?.();
  window.focus();
  // Go on after two seconds in any case: without such a plugin the sign-in
  // works with the settings window active, too
  for (let i = 0; i < 20 && activeWindow !== window; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
