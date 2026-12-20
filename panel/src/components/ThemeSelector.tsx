import { useState } from "react";
import { resolveTheme, selectTheme, THEMES } from "../lib/themes";

export function ThemeSelector() {
  const [selected, setSelected] = useState(() =>
    resolveTheme(location.search, document.documentElement.dataset.theme ?? null));
  return <fieldset className="surface p-5">
    <legend className="px-1 font-mono text-xs text-white/75">Tema</legend>
    <div className="flex flex-wrap gap-2">
      {THEMES.map(({ id, label }) => <label key={id}
        className="flex cursor-pointer items-center gap-2 rounded-lg border border-ink-line px-3 py-2 text-sm">
        <input type="radio" name="panel-theme" checked={id === selected} onChange={() => {
          selectTheme(id);
          setSelected(id);
        }} />
        <span aria-hidden className="theme-swatch" data-swatch={id} />
        {label}
      </label>)}
    </div>
  </fieldset>;
}
