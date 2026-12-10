import type { Config } from "tailwindcss";

export default {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Brand colors are CSS variables (src/app/globals.css) so a theme can
        // override them; <alpha-value> keeps opacity modifiers working.
        ink: "rgb(var(--ink) / <alpha-value>)",
        page: "rgb(var(--page) / <alpha-value>)",
        panel: {
          50: "rgb(var(--panel-50) / <alpha-value>)",
          100: "rgb(var(--panel-100) / <alpha-value>)",
          200: "rgb(var(--panel-200) / <alpha-value>)",
          300: "rgb(var(--panel-300) / <alpha-value>)",
          400: "rgb(var(--panel-400) / <alpha-value>)",
          500: "rgb(var(--panel-500) / <alpha-value>)",
          600: "rgb(var(--panel-600) / <alpha-value>)",
          700: "rgb(var(--panel-700) / <alpha-value>)",
          800: "rgb(var(--panel-800) / <alpha-value>)",
          900: "rgb(var(--panel-900) / <alpha-value>)",
        },
      },
      boxShadow: {
        card: "0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 24px 48px -12px rgba(0, 0, 0, 0.08)",
        "card-hover": "0 10px 15px -3px rgba(0, 0, 0, 0.05), 0 32px 64px -12px rgba(0, 0, 0, 0.1)",
        glass: "0 8px 32px 0 rgba(31, 38, 135, 0.07)",
      },
      animation: {
        "slide-up-fade": "slide-up-fade 0.4s cubic-bezier(0.16, 1, 0.3, 1)",
        "fade-in": "fade-in 0.3s ease-out",
        "zoom-in": "zoom-in 0.2s ease-out",
      },
      keyframes: {
        "slide-up-fade": {
          "0%": { opacity: "0", transform: "translateY(10px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
        "fade-in": {
          "0%": { opacity: "0" },
          "100%": { opacity: "1" },
        },
        "zoom-in": {
          "0%": { opacity: "0", transform: "scale(0.95)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
      },
    },
  },
  plugins: [],
} satisfies Config;
