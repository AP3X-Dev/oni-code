module.exports = {
  content: {
    relative: true,
    files: [
      "./AG3NT UI.html",
      "./app.jsx",
      "./components/**/*.jsx",
    ],
  },
  theme: {
    extend: {
      colors: {
        ink: {
          900: "#000000",
          850: "#070707",
          800: "#0a0a0a",
          750: "#0f0f0f",
          700: "#111111",
          600: "#151515",
          500: "#1a1a1a",
          450: "#1f1f1f",
          400: "#222222",
          300: "#2a2a2a",
          200: "#333333",
        },
        accent: {
          DEFAULT: "#ff2d2d",
          soft: "#ff5c5c",
          hot: "#ff0d0d",
        },
      },
      fontFamily: {
        sans: ["Geist", "Inter", "ui-sans-serif", "system-ui"],
        mono: ["Geist Mono", "ui-monospace", "SFMono-Regular"],
      },
      boxShadow: {
        glow: "0 0 24px -4px rgba(255,45,45,0.45)",
        panel: "0 1px 0 0 rgba(255,255,255,0.04) inset, 0 0 0 1px rgba(255,255,255,0.04), 0 8px 24px rgba(0,0,0,0.4)",
      },
      keyframes: {
        pulseDot: {
          "0%, 100%": { opacity: "1", transform: "scale(1)" },
          "50%": { opacity: ".6", transform: "scale(.92)" },
        },
        shimmer: {
          "0%": { backgroundPosition: "-200% 0" },
          "100%": { backgroundPosition: "200% 0" },
        },
        ringSpin: {
          to: { transform: "rotate(360deg)" },
        },
        orbBreath: {
          "0%, 100%": { boxShadow: "0 0 32px 4px rgba(255,30,30,0.55), inset 0 0 24px rgba(0,0,0,0.6)" },
          "50%": { boxShadow: "0 0 60px 8px rgba(255,30,30,0.85), inset 0 0 24px rgba(0,0,0,0.6)" },
        },
      },
      animation: {
        pulseDot: "pulseDot 1.6s ease-in-out infinite",
        shimmer: "shimmer 2.4s linear infinite",
        ringSpin: "ringSpin 1s linear infinite",
        orbBreath: "orbBreath 3.4s ease-in-out infinite",
      },
    },
  },
};
