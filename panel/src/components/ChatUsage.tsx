import { useUsage } from "../lib/use-usage";
import { bucketName, isExpired, usageTone, TONE_FILL, TONE_TEXT, type UsageWindow } from "../lib/usage";

const MAX_METERS = 3;
const SHORT_WINDOW: Record<string, string> = { "7 días": "7d", "5 horas": "5h", mes: "mes" };
const meterName = (w: UsageWindow) => [bucketName(w), SHORT_WINDOW[w.window] ?? w.window].filter(Boolean).join(" · ");

/** Usage windows of the account behind this session's agent, as slim meters above the chat. */
export function ChatUsage({ agentId }: { agentId: string }) {
  const { report } = useUsage();
  const now = Date.now();
  const account = report?.accounts.find(a => a.agentId === agentId && a.windows.some(w => !isExpired(w, now)));
  const windows = account?.windows.filter(w => !isExpired(w, now)).sort((a, b) => b.usedPct - a.usedPct).slice(0, MAX_METERS) ?? [];
  if (!windows.length) return null;
  return <div className="chat-usage" aria-label="Uso de la cuenta de este agente">
    {windows.map(w => {
      const tone = usageTone(w.usedPct);
      const name = meterName(w);
      return <span key={w.bucket + "|" + w.window} className="chat-usage-meter" title={`${name}: ${Math.round(w.usedPct)}% usado`}>
        <span className="chat-usage-name">{name}</span>
        <span className="chat-usage-bar" aria-hidden><span className={TONE_FILL[tone]} style={{ width: `${Math.min(100, Math.max(0, w.usedPct))}%` }} /></span>
        <span className={TONE_TEXT[tone]}>{Math.round(w.usedPct)}%</span>
      </span>;
    })}
  </div>;
}
