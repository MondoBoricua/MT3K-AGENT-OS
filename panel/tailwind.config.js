import colors from "tailwindcss/colors.js";

/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  future: { hoverOnlyWhenSupported: true },
  theme: {
    extend: {
      colors: {
        // MT3K brand palette (from MT3K-WEB global.css) — near-black hue 270 base
        ink: {
          900: "var(--ink-900)",
          850: "var(--ink-850)",
          800: "var(--ink-800)",
          700: "var(--ink-700)",
          line: "var(--ink-line)", // hairline on glass: translucent white, not an opaque grey
        },
        accent: "var(--accent)",       // MT3K brand red (#d4202b family)
        "accent-bright": "var(--accent-bright)",
        // brand amber as the bare `amber`, plus the stock shades (amber-200, amber-400/40…) the components use
        amber: { ...colors.amber, DEFAULT: "oklch(80% 0.15 75 / <alpha-value>)" },
      },
      fontFamily: {
        mono: ["ui-monospace", "SF Mono", "JetBrains Mono", "Panel Terminal Symbols", "Symbols Nerd Font Mono", "monospace"],
      },
    },
  },
  plugins: [],
};
