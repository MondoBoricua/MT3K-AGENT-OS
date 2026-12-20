import { createElement as h, type ReactNode } from "react";

import { ChatIcon } from "./chat-icon.ts";

export function unwrapPaneMessage(text: string, user: boolean) {
  if (user) text = text.replace(/<system-reminder>(?:(?!<\/?system-reminder>)[\s\S])*<\/system-reminder>/g, "");
  const pasted = user && /^\s*<pasted_content id="[^"<>\r\n]+">((?:(?!<\/?pasted_content\b)[\s\S])*)<\/pasted_content>\s*$/.exec(text);
  return pasted ? { text: pasted[1].trim(), pasted: true } : { text, pasted: false };
}

function inline(text: string): ReactNode[] {
  const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|\[([^\]\n]+)\]\(([^\s)]+)\)/g;
  const nodes: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(tokens)) {
    const [raw, code, bold, underscoreBold, italic, underscoreItalic, label, url] = match;
    const key = match.index!;
    nodes.push(text.slice(end, key));
    if (code) nodes.push(h("code", { key, className: "pane-chat-code" }, code));
    else if (bold || underscoreBold) nodes.push(h("strong", { key }, bold || underscoreBold));
    else if (italic || underscoreItalic) nodes.push(h("em", { key }, italic || underscoreItalic));
    else if (/^https?:\/\//i.test(url) && URL.canParse(url)) {
      nodes.push(h("a", { key, href: url, rel: "noopener noreferrer", title: url, target: "_blank", className: "underline text-[var(--info)]" }, label));
    } else nodes.push(raw);
    end = key + raw.length;
  }
  nodes.push(text.slice(end));
  return nodes;
}

const listItem = /^(?:([-+*])|(\d{1,9})\.)\s+(.+)$/;

export function paneMarkdown(text: string, copy: (text: string) => void): ReactNode[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const nodes: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const key = i;
    const line = lines[i];
    if (/^```[^ `]*\s*$/.test(line)) {
      const end = lines.findIndex((candidate, index) => index > i && /^```\s*$/.test(candidate));
      if (end < 0) {
        nodes.push(h("p", { key }, lines.slice(i).join("\n")));
        break;
      }
      const code = lines.slice(i + 1, end).join("\n");
      nodes.push(h("div", { key, className: "pane-chat-block" },
        h("div", { className: "chat-code-header" }, h("span", null, line.slice(3).trim() || "text"),
          h("button", { type: "button", "aria-label": "copiar código", onClick: () => copy(code) }, h(ChatIcon, { name: "copy" }))),
        h("pre", { className: "overflow-x-auto p-2 text-xs" }, h("code", null, code))));
      i = end;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      nodes.push(h(`h${heading[1].length}`, { key, className: "font-semibold" }, inline(heading[2])));
      continue;
    }
    const first = listItem.exec(line);
    if (first) {
      const ordered = Boolean(first[2]);
      const items = [];
      while (i < lines.length) {
        const item = listItem.exec(lines[i]);
        if (!item || Boolean(item[2]) !== ordered) break;
        items.push(h("li", { key: i }, inline(item[3])));
        i++;
      }
      i--;
      nodes.push(h(ordered ? "ol" : "ul", {
        key, start: ordered ? Number(first[2]) : undefined,
        className: ordered ? "list-decimal pl-5" : "list-disc pl-5",
      }, items));
      continue;
    }
    nodes.push(line ? h("p", { key }, inline(line)) : h("br", { key }));
  }
  return nodes;
}
