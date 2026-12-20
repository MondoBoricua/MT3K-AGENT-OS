import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { fsList } from "../lib/api";
import { applyMention, findMention, rankMentionEntries, splitMentionQuery, type Mention, type MentionEntry } from "../lib/mention";

const LOOKUP_DELAY_MS = 90;

type Props = { text: string; setText: (text: string) => void; field: RefObject<HTMLTextAreaElement | null>; cwd?: string; host?: string };

/** "@" in the chat field opens a menu of the session folder's files; picking one writes its path. */
export function useChatMention({ text, setText, field, cwd, host }: Props) {
  const [mention, setMention] = useState<Mention | null>(null);
  const [entries, setEntries] = useState<MentionEntry[]>([]);
  const [active, setActive] = useState(0);
  const dismissed = useRef<number | null>(null); // start of a mention closed with Escape

  const track = () => {
    const el = field.current;
    const found = el && cwd ? findMention(el.value, el.selectionStart ?? el.value.length) : null;
    if (!found) dismissed.current = null;
    setMention(found && dismissed.current !== found.start ? found : null);
  };
  useEffect(track, [text, cwd]); // eslint-disable-line react-hooks/exhaustive-deps

  const { dir, name } = splitMentionQuery(mention?.query ?? "");
  const open = mention !== null;
  useEffect(() => {
    if (!open || !cwd) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fsList(dir ? `${cwd}/${dir}` : cwd, host, controller.signal).then(listing => {
        if (!controller.signal.aborted) setEntries(listing?.ok ? listing.entries : []);
      });
    }, LOOKUP_DELAY_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, cwd, host, dir]);

  const ranked = open ? rankMentionEntries(entries, name) : [];
  useEffect(() => setActive(0), [name, dir]);

  const pick = (entry: MentionEntry) => {
    const el = field.current;
    if (!el || !mention) return;
    const cursor = el.selectionStart ?? el.value.length;
    const next = applyMention(el.value, mention, cursor, dir ? `${dir}/${entry.name}` : entry.name, entry.dir);
    setText(next.text);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(next.cursor, next.cursor); track(); });
  };

  /** Returns true when the key was used by the menu. */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || !ranked.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive(index => (index + (event.key === "ArrowDown" ? 1 : ranked.length - 1)) % ranked.length);
      return true;
    }
    if ((event.key === "Enter" && !event.metaKey && !event.ctrlKey) || event.key === "Tab") {
      event.preventDefault();
      pick(ranked[Math.min(active, ranked.length - 1)]);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      dismissed.current = mention?.start ?? null;
      setMention(null);
      return true;
    }
    return false;
  };

  const menu = open && ranked.length > 0 && <ul className="chat-mention" role="listbox" aria-label="Archivos de la carpeta de la sesión">
    {ranked.map((entry, index) => <li key={entry.name} role="option" aria-selected={index === active}>
      <button type="button" tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => pick(entry)}>
        <span aria-hidden>{entry.dir ? "▸" : "·"}</span>{dir ? `${dir}/` : ""}{entry.name}{entry.dir ? "/" : ""}
      </button>
    </li>)}
  </ul>;
  return { menu, onKeyDown, track };
}
