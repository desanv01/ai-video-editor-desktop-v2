/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      fontFamily: { sans: ["Segoe UI", "Arial", "sans-serif"] },
      colors: {
        // Segment action colors
        action: {
          keep: { DEFAULT: "#22c55e", light: "#dcfce7", dark: "#166534" },
          cut: { DEFAULT: "#ef4444", light: "#fee2e2", dark: "#991b1b" },
          shorten: { DEFAULT: "#3b82f6", light: "#dbeafe", dark: "#1e40af" },
          highlight: { DEFAULT: "#eab308", light: "#fef9c3", dark: "#854d0e" },
        },
        // App palette
        surface: {
          DEFAULT: "rgb(var(--surface-base) / <alpha-value>)",
          raised: "rgb(var(--surface-raised) / <alpha-value>)",
          overlay: "rgb(var(--surface-overlay) / <alpha-value>)",
          border: "rgb(var(--surface-border) / <alpha-value>)",
        },
        accent: { DEFAULT: "#0f766e", hover: "#115e59", foreground: "#5eead4", focus: "#99f6e4" },
        gray: {
          100: "rgb(var(--text-main) / <alpha-value>)",
          200: "rgb(var(--text-secondary) / <alpha-value>)",
          300: "rgb(var(--text-tertiary) / <alpha-value>)",
          400: "rgb(var(--text-muted) / <alpha-value>)",
          500: "rgb(var(--text-subtle) / <alpha-value>)",
          600: "rgb(var(--text-placeholder) / <alpha-value>)",
        },
      },
    },
  },
  plugins: [],
};
