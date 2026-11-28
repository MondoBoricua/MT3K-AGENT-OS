import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { snapshotCols, trimTrailingSnapshotBlankLines, xtermFrame } from "../lib/xterm-frame";

/** Imperativo pa'l botón 📋: selección de xterm o pantalla visible. */
export type XtermViewHandle = {
  getCopyText: () => string;
};

type Props = {
  lines: readonly string[];
  fontSize: number;
  onWidth: (width: number, cols: number) => void;
};

const XtermView = forwardRef<XtermViewHandle, Props>(function XtermView(props, ref) {
  const container = useRef<HTMLDivElement>(null);
  const termApi = useRef<Terminal | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const update = useRef<() => void>(() => {});

  useImperativeHandle(ref, () => ({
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
    const el = container.current!;
    const term = new Terminal({
      disableStdin: true,
      scrollback: 2000,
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
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.loadAddon(new WebLinksAddon((_, url) => window.open(url, "_blank", "noopener,noreferrer")));
    term.unicode.activeVersion = "11";
    term.open(el);
    let disposed = false;
    let busy = false;
    let previous: readonly string[] | null = null;
    let widest = 80;

    const render = () => {
      if (disposed || busy) return;
      const { lines, fontSize, onWidth } = latest.current;
      const trimmed = trimTrailingSnapshotBlankLines(lines);
      const { viewportY, baseY } = term.buffer.active;
      const atBottom = viewportY === baseY;
      term.options.fontSize = fontSize;
      widest = Math.max(widest, snapshotCols(trimmed));
      onWidth(el.parentElement!.clientWidth, widest);
      const dims = fit.proposeDimensions();
      if (!dims) return;
      const cols = Math.max(widest, dims.cols);
      if (cols !== term.cols || dims.rows !== term.rows) {
        term.resize(cols, dims.rows);
        previous = null;
      }
      const bytes = xtermFrame(previous, lines, term.rows);
      if (!bytes) return;
      busy = true;
      term.write(bytes, () => {
        if (disposed) return;
        previous = trimmed;
        if (atBottom) term.scrollToBottom();
        else term.scrollToLine(Math.min(viewportY, term.buffer.active.baseY));
        busy = false;
        render();
      });
    };
    update.current = render;
    const observer = new ResizeObserver(render);
    observer.observe(el);
    render();
    return () => {
      disposed = true;
      termApi.current = null;
      observer.disconnect();
      update.current = () => {};
      term.dispose();
    };
  }, []);

  useEffect(() => { update.current(); }, [props.lines, props.fontSize]);

  return <div className="flex-1 min-h-0 min-w-0 overflow-x-auto overflow-y-hidden bg-black px-3 py-2 font-mono">
    <div ref={container} className="h-full w-full" />
  </div>;
});

export default XtermView;