import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Terminal, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { ansiToHtml, type BranchTitles } from "../lib/ansi";
import { snapshotLine, snapshotCols, trimTrailingSnapshotBlankLines, xtermFrame } from "../lib/xterm-frame";

/** Imperativo pa'l botón 📋: selección de xterm o pantalla visible. */
export type XtermViewHandle = {
  getCopyText: () => string;
  jumpToBottom: () => void;
  hasSelection: () => boolean;
};

type Props = {
  lines: readonly string[];
  fontSize: number;
  branches: BranchTitles;
  onLinkClick: React.MouseEventHandler<HTMLElement>;
  scrollback?: number;
  onScrolledUp?: (up: boolean) => void;
  altTui?: boolean;
  onWheel?: (event: WheelEvent, element: HTMLElement) => void;
  onWidth?: (width: number, cols: number) => void;
};

const XtermView = forwardRef<XtermViewHandle, Props>(function XtermView(props, ref) {
  const container = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const el = container.current!;
    const check = () => { if (el.clientWidth > 0 && el.clientHeight > 0) setReady(true); };
    const observer = new ResizeObserver(check);
    observer.observe(el);
    check();
    return () => observer.disconnect();
  }, []);
  const termApi = useRef<Terminal | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const update = useRef<() => void>(() => {});

  useImperativeHandle(ref, () => ({
    jumpToBottom: () => termApi.current?.scrollToBottom(),
    hasSelection: () => !!termApi.current?.hasSelection(),
    getCopyText: () => {
      const term = termApi.current;
      if (!term) return "";
      const picked = term.getSelection();
      if (picked) return picked;
      const { viewportY } = term.buffer.active;
      const rows: string[] = [];
      for (let row = 0; row < term.rows; row++) {
        const bufLine = term.buffer.active.getLine(viewportY + row);
        if (bufLine) rows.push(bufLine.translateToString(true).replace(/\s+$/g, ""));
      }
      return rows.join("\n").replace(/\s+$/g, "");
    },
  }), []);

  useEffect(() => {
    if (!ready) return;
    const el = container.current!;
    if (!el.clientWidth || !el.clientHeight) { setReady(false); return; }
    const term = new Terminal({
      disableStdin: true,
      scrollback: latest.current.scrollback ?? 2000,
      allowProposedApi: true,
      fontFamily: getComputedStyle(el).fontFamily,
      fontSize: latest.current.fontSize,
      fontWeightBold: "600",
      theme: {
        background: "#000000", foreground: "#e6e6e6",
        black: "#1c1c1c", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510",
        blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#cccccc",
        brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543",
        brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#ffffff",
      },
    });
    termApi.current = term;
    let cleanup: (() => void) | undefined;
    try {
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new Unicode11Addon());
      term.loadAddon(new WebLinksAddon((_, url) => /^https?:\/\//i.test(url) && window.open(url, "_blank", "noopener,noreferrer")));
      term.unicode.activeVersion = "11";
      term.open(el);
      let disposed = false;
      let busy = false;
      let previous: readonly string[] | null = null;
      let widest = 80;
      let shrinkTarget = 0;
      let shrinkSince = 0;
      let shrinkTimer: ReturnType<typeof setTimeout> | undefined;

      // xterm 6 mueve su historial desde el elemento desplazable del viewport, que no consulta el manejador
      // personalizado: con un TUI dueño de la rueda se corta el evento en captura, antes de que llegue a xterm.
      const captureWheel = (event: WheelEvent) => {
        // zoom del navegador (ctrl/⌘ + rueda, pellizco) y gestos horizontales no son del TUI
        if (!latest.current.altTui || event.ctrlKey || event.metaKey || event.deltaY === 0) return;
        event.preventDefault();
        event.stopPropagation();
        latest.current.onWheel?.(event, el);
      };
      el.addEventListener("wheel", captureWheel, { capture: true, passive: false });
      term.attachCustomWheelEventHandler(event => !latest.current.altTui || event.ctrlKey || event.metaKey || event.deltaY === 0);

      // Reuse the exact HTML matcher on the last committed ANSI snapshot.
      // The inert template is never inserted into the document.
      const template = document.createElement("template");
      // A virtual anchor forwards the native link hover to the existing delegated
      // preview hook without intercepting xterm selection or pointer hit testing.
      let hoverAnchor: HTMLAnchorElement | undefined;
      let hoverValid: (() => boolean) | undefined;
      let leaveTimer: ReturnType<typeof setTimeout> | undefined;
      const clearHover = () => { clearTimeout(leaveTimer); hoverAnchor?.remove(); hoverAnchor = undefined; hoverValid = undefined; };
      // snapshot row behind buffer row y (1-based), anchored to the bottom of the last written frame
      const rawAt = (y: number) => {
        const buffer = term.buffer.active;
        return previous?.[y - 1 - (buffer.baseY + buffer.cursorY - (previous?.length ?? 0) + 1)];
      };
      const scroll = term.onScroll(() => {
        clearHover();
        latest.current.onScrolledUp?.(term.buffer.active.viewportY < term.buffer.active.baseY);
      });
      const provider = term.registerLinkProvider({
        provideLinks(y, callback) {
          const buffer = term.buffer.active;
          const row = buffer.getLine(y - 1);
          const raw = rawAt(y);
          // A link stays usable across ticks while its own row is unchanged (a clock elsewhere must not kill it).
          const current = () => !busy && rawAt(y) === raw;
          if (busy || !row || raw === undefined) return callback(undefined);
          template.innerHTML = ansiToHtml(snapshotLine(raw), { branches: latest.current.branches });
          const plain = template.content.textContent ?? "";
          if (plain.trimEnd() !== row.translateToString(true).trimEnd()) return callback(undefined);
          // Map UTF-16 offsets to actual xterm cells, including wide/combined glyphs.
          const cells: number[] = [];
          for (let col = 0; col < row.length; col++) {
            const cell = row.getCell(col);
            if (!cell?.getWidth()) continue;
            const chars = cell.getChars() || " ";
            for (let i = 0; i < chars.length; i++) cells.push(col + 1);
          }
          const links: ILink[] = [];
          for (const anchor of template.content.querySelectorAll<HTMLAnchorElement>("a[data-fs-path], a[data-git-branch]")) {
            const range = document.createRange();
            range.setStart(template.content, 0);
            range.setEndBefore(anchor);
            const start = range.toString().length;
            const label = anchor.textContent ?? "";
            const first = cells[start];
            const last = cells[start + label.length - 1];
            if (!label || !first || !last) continue;
            const path = anchor.getAttribute("data-fs-path");
            const line = anchor.getAttribute("data-fs-line");
            const branch = anchor.getAttribute("data-git-branch");
            links.push({
              text: label,
              range: { start: { x: first, y }, end: { x: last + (row.getCell(last - 1)?.getWidth() ?? 1) - 1, y } },
              hover(event) {
                if (!path || !current() || term.getSelection() || event.buttons) return;
                // xterm re-announces the same link after every repaint: keep the anchor, or the card would blink
                if (hoverAnchor && hoverAnchor.dataset.fsPath === path && (hoverAnchor.dataset.fsLine ?? "") === (line ?? "")) {
                  clearTimeout(leaveTimer);
                  hoverValid = current;
                  return;
                }
                clearHover();
                const target = document.createElement("a");
                target.hidden = true;
                target.dataset.fsPath = path;
                if (line) target.dataset.fsLine = line;
                el.appendChild(target);
                hoverAnchor = target;
                hoverValid = current;
                target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: event.clientX, clientY: event.clientY }));
              },
              leave(event) {
                if (!hoverAnchor) return;
                const anchor = hoverAnchor, relatedTarget = event.relatedTarget;
                clearTimeout(leaveTimer);
                leaveTimer = setTimeout(() => {
                  if (hoverAnchor !== anchor) return;
                  anchor.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget }));
                  clearHover();
                }, 60);
              },
              activate(event) {
                if (!current() || term.getSelection()) return;
                event.preventDefault();
                // Delegate through the existing React click handler, never an href.
                const target = document.createElement("a");
                target.hidden = true;
                if (path) { target.dataset.fsPath = path; if (line) target.dataset.fsLine = line; }
                else if (branch) target.dataset.gitBranch = branch;
                el.parentElement!.appendChild(target);
                try { target.click(); } finally { target.remove(); }
              },
            });
          }
          callback(links.length ? links : undefined);
        },
      });

      const render = () => {
        if (disposed || busy || term.getSelection() || !el.clientWidth || !el.clientHeight) return;
        const { lines, fontSize, onWidth } = latest.current;
        const trimmed = trimTrailingSnapshotBlankLines(lines);
        const { viewportY, baseY } = term.buffer.active;
        const atBottom = viewportY === baseY;
        term.options.fontSize = fontSize;
        const wanted = Math.max(80, snapshotCols(trimmed));
        // Grow immediately; shrink only after the same smaller width persists
        // for 250ms, including when no further snapshots arrive.
        if (wanted >= widest) {
          widest = wanted;
          shrinkTarget = 0;
          clearTimeout(shrinkTimer);
        } else if (wanted !== shrinkTarget) {
          shrinkTarget = wanted;
          shrinkSince = Date.now();
          clearTimeout(shrinkTimer);
          shrinkTimer = setTimeout(render, 250);
        } else if (Date.now() - shrinkSince >= 250) {
          widest = wanted;
          shrinkTarget = 0;
        } else {
          // the timer fired early: wait out the remainder instead of staying wide
          clearTimeout(shrinkTimer);
          shrinkTimer = setTimeout(render, 250 - (Date.now() - shrinkSince));
        }
        onWidth?.(el.parentElement!.clientWidth, widest);
        const dims = fit.proposeDimensions();
        if (!dims) return;
        const cols = Math.max(widest, dims.cols);
        if (cols !== term.cols || dims.rows !== term.rows) {
          clearHover();
          term.resize(cols, dims.rows);
          previous = null;
        }
        const bytes = xtermFrame(previous, lines, term.rows);
        if (!bytes) return;
        busy = true;
        term.write(bytes, () => {
          if (disposed) return;
          previous = trimmed;
          if (!term.getSelection()) {
            if (atBottom) term.scrollToBottom();
            else term.scrollToLine(Math.min(viewportY, term.buffer.active.baseY));
          }
          latest.current.onScrolledUp?.(term.buffer.active.viewportY < term.buffer.active.baseY);
          busy = false;
          if (hoverAnchor && !hoverValid?.()) clearHover();
          render();
        });
      };
      const selection = term.onSelectionChange(() => { if (term.getSelection()) clearHover(); render(); });
      update.current = render;
      const observer = new ResizeObserver(render);
      observer.observe(el);
      cleanup = () => {
        disposed = true;
        termApi.current = null;
        observer.disconnect();
        clearTimeout(shrinkTimer);
        clearHover();
        scroll.dispose();
        el.removeEventListener("wheel", captureWheel, { capture: true });
        selection.dispose();
        provider.dispose();
        update.current = () => {};
        term.dispose();
      };
      render();
      return cleanup;
    } catch (error) {
      if (cleanup) cleanup();
      else { termApi.current = null; term.dispose(); }
      throw error;
    }
  }, [ready]);

  useEffect(() => { update.current(); }, [props.lines, props.fontSize]);

  return <div onClick={props.onLinkClick} className="flex-1 min-h-0 min-w-0 overflow-x-auto overflow-y-hidden bg-black px-3 py-2 font-mono">
    <div ref={container} className="h-full w-full" />
  </div>;
});

export default XtermView;