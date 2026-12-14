import { execFile } from 'node:child_process';
import { platform } from 'node:os';

/**
 * Escape a string for an AppleScript double-quoted literal. Usernames come from
 * an Instagram export — untrusted text that ends up inside a shell-invoked
 * script — so a name containing a quote must not be able to close the literal
 * and append its own AppleScript.
 *
 * Backslashes are escaped first; doing it after would double the backslash that
 * was just added in front of a quote.
 */
export function escapeAppleScript(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n|[\r\n]/g, ' ');
}

export function notifyScript(title: string, body: string): string {
  return `display notification "${escapeAppleScript(body)}" ` +
         `with title "${escapeAppleScript(title)}"`;
}

function names(list: string[]): string {
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  if (list.length === 3) return `${list[0]}, ${list[1]} and ${list[2]}`;
  return `${list.slice(0, 3).join(', ')} and ${list.length - 3} others`;
}

/**
 * A short, readable line naming who left without overflowing the banner.
 * `vanished` are accounts gone from both of your lists, which is a deactivated
 * or deleted account far more often than an unfollow, and is said so.
 */
export function unfollowerMessage(lost: string[], vanished: string[] = []): string | null {
  const parts: string[] = [];
  if (lost.length) parts.push(`${names(lost)} unfollowed you`);
  if (vanished.length) {
    parts.push(`${names(vanished)} ${vanished.length === 1 ? 'is' : 'are'} gone — likely deactivated, not unfollowed`);
  }
  return parts.length ? parts.join('. ') : null;
}

/**
 * Fire-and-forget desktop notification. Never throws and never rejects: a
 * notification failing must not take down an ingest that already succeeded.
 * A no-op off macOS rather than an error.
 */
export function notify(title: string, body: string): void {
  if (platform() !== 'darwin') return;
  try {
    execFile('osascript', ['-e', notifyScript(title, body)], () => { /* ignore */ });
  } catch {
    /* ignore */
  }
}
