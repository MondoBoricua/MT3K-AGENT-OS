/**
 * Parser incremental de tramas SSE (`text/event-stream`) y consumidor `fetch` para streams de chat ACP.
 * Separado del hook de React para probar fronteras de chunks, 401 y cancelación sin DOM.
 */

export function createSseBufferParser(onData: (data: string) => void) {
  let buf = "";

  const push = (chunkText: string) => {
    buf += chunkText.replace(/\r\n/g, "\n");
    for (;;) {
      const sep = buf.indexOf("\n\n");
      if (sep === -1) break;
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("data:")) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
      if (dataLines.length > 0) onData(dataLines.join("\n"));
    }
  };

  const flush = () => {
    if (!buf.trim()) {
      buf = "";
      return;
    }
    push("\n\n");
  };

  return { push, flush };
}

export type FetchStreamResult = "eof" | "aborted" | "unauthorized" | "error";

export async function consumeAcpFetchStream(opts: {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  fetchFn?: typeof fetch;
  onOpen?: () => void;
  onData: (data: string) => void;
  onUnauthorized?: () => void;
}): Promise<FetchStreamResult> {
  const { url, headers, signal, fetchFn = fetch, onOpen, onData, onUnauthorized } = opts;
  try {
    const res = await fetchFn(url, {
      headers: { ...headers, accept: "text/event-stream" },
      signal,
    });
    if (signal.aborted) return "aborted";
    if (res.status === 401) {
      onUnauthorized?.();
      return "unauthorized";
    }
    if (!res.ok || !res.body) return "error";
    onOpen?.();
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const parser = createSseBufferParser(onData);
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          return "aborted";
        }
        const { value, done } = await reader.read();
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          return "aborted";
        }
        if (done) break;
        parser.push(dec.decode(value, { stream: true }));
      }
      const tail = dec.decode();
      if (tail) parser.push(tail);
      parser.flush();
      return "eof";
    } finally {
      signal.removeEventListener("abort", onAbort);
      reader.releaseLock?.();
    }
  } catch {
    return signal.aborted ? "aborted" : "error";
  }
}
