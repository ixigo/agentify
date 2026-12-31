import js from "@eslint/js";
import globals from "globals";

export default [
  {
    // evals/ holds benchmark task payloads (mini-repos graded in containers),
    // not host-repo source.
    ignores: [".*/", "node_modules/", "skills/", "docs/", "pages/", "path/", "evals/",
      // Scenario bodies, not modules: their globals are supplied by the runner.
      "test/fixtures/web-app/*.js"],
  },
  js.configs.recommended,
  {
    files: ["src/**/*.js", "src/**/*.mjs", "test/**/*.js", "test/**/*.mjs", "eslint.config.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: globals.node,
    },
    rules: {
      "no-unused-vars": ["error", {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        caughtErrors: "none",
        ignoreRestSiblings: true,
      }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      // False-positives on let-then-assign-in-try patterns where the initial
      // value is the catch-path fallback.
      "no-useless-assignment": "off",
      // A CLI tool legitimately matches ANSI escape sequences.
      "no-control-regex": "off",
    },
  },
  {
    // Parts of these programs run inside the tested page.
    files: ["src/core/webtest-programs.js"],
    languageOptions: { globals: globals.browser },
  },
];
