import { useUsage } from "../lib/use-usage";
import { bucketName, fmtReset, isExpired, usageTone, TONE_FILL, TONE_TEXT, type UsageWindow } from "../lib/usage";

const MAX_METERS = 3;
const shortWindow = (window: string) => window.replace(/^7 días\b/, "7d").replace(/^5 horas\b/, "5h");
const meterName = (w: UsageWindow) => [bucketName(w), shortWindow(w.window)].filter(Boolean).join(" · ");

/** Usage windows of the account behind this session's agent, as slim meters above the chat, and when they reset. */
export function ChatUsage({ agentId }: { agentId: string }) {
  const { report } = useUsage();
  const now = Date.now();
  const account = report?.accounts.find(a => a.agentId === agentId && a.windows.some(w => !isExpired(w, now)));
  const windows = account?.windows.filter(w => !isExpired(w, now)).sort((a, b) => b.usedPct - a.usedPct).slice(0, MAX_METERS) ?? [];
  if (!windows.length) return null;
  // One reset note for the line: the window that resets first, which is the one worth waiting for.
  const nextReset = windows.map(w => w.resetsAt).filter((at): at is string => Boolean(at)).sort()[0] ?? null;
  const resetNote = fmtReset(nextReset, now);
  return <div className="chat-usage" aria-label="Uso de la cuenta de este agente">
    {windows.map(w => {
      const tone = usageTone(w.usedPct);
      const name = meterName(w);
      const reset = fmtReset(w.resetsAt, now);
      return <span key={w.bucket + "|" + w.window} className="chat-usage-meter" title={`${name}: ${Math.round(w.usedPct)}% usado${reset ? ` · reinicia ${reset}` : ""}`}>
        <span className="chat-usage-name">{name}</span>
        <span className="chat-usage-bar" aria-hidden><span className={TONE_FILL[tone]} style={{ width: `${Math.min(100, Math.max(0, w.usedPct))}%` }} /></span>
        <span className={TONE_TEXT[tone]}>{Math.round(w.usedPct)}%</span>
      </span>;
    })}
    {resetNote && <span className="chat-usage-reset">↻ {resetNote}</span>}
  </div>;
}
