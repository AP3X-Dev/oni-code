import tseslint from "typescript-eslint";

export default [
  {
    ignores: ["dist/**", "node_modules/**", ".claude/**"],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      // Allow the intentional `any` we use to widen patches through the
      // messagesChannel reducer boundary (see src/nodes/compaction.ts).
      "@typescript-eslint/no-explicit-any": "off",
      // We have several intentionally narrow re-export / type-shim uses that
      // trip the stricter import rules.
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // Tool schemas use `unknown` and structured casts heavily — keep strict
      // behavior but allow numeric-looking string unions.
      "@typescript-eslint/no-empty-object-type": "off",
      // JSX files import React even when the jsx pragma is "react" — the
      // jsx-runtime transform is not what we're using.
      "@typescript-eslint/no-var-requires": "off",
    },
  },
];
