// "@" file picker for the chat composer: find the mention under the cursor, rank a folder listing, insert the pick.
export type Mention = { start: number; query: string };
export type MentionEntry = { name: string; dir: boolean };

const MENTION_AT_CURSOR = /(?:^|\s)@([^\s@"]*)$/;
export const MENTION_LIMIT = 30;

/** The "@word" that ends at the cursor, or null. An "@" inside a word (an e-mail) does not count. */
export function findMention(text: string, cursor: number): Mention | null {
  const match = MENTION_AT_CURSOR.exec(text.slice(0, cursor));
  if (!match) return null;
  return { start: cursor - match[1].length - 1, query: match[1] };
}

/** "src/comp" -> folder "src" and name filter "comp"; "comp" -> folder "" and filter "comp". */
export function splitMentionQuery(query: string): { dir: string; name: string } {
  const cut = query.lastIndexOf("/");
  return cut < 0 ? { dir: "", name: query } : { dir: query.slice(0, cut), name: query.slice(cut + 1) };
}

/** Entries whose name contains the filter: prefix matches first, then folders, then by name. Dotfiles only when asked. */
export function rankMentionEntries(entries: MentionEntry[], name: string): MentionEntry[] {
  const needle = name.toLowerCase();
  const startsWith = (entry: MentionEntry) => entry.name.toLowerCase().startsWith(needle);
  return entries
    .filter(entry => (needle.startsWith(".") || !entry.name.startsWith(".")) && entry.name.toLowerCase().includes(needle))
    .sort((a, b) => Number(startsWith(b)) - Number(startsWith(a)) || Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
    .slice(0, MENTION_LIMIT);
}

/** Replaces the mention with the pick. A file is followed by a space; a folder ends in "/" so the menu stays inside it. */
export function applyMention(text: string, mention: Mention, cursor: number, path: string, dir: boolean): { text: string; cursor: number } {
  const full = dir ? path + "/" : path;
  const spaced = /\s/.test(full);
  const inserted = spaced ? `@"${full}"` : "@" + full;
  const tail = dir && !spaced ? "" : " ";
  const next = text.slice(0, mention.start) + inserted + tail + text.slice(cursor);
  return { text: next, cursor: mention.start + inserted.length + tail.length };
}
