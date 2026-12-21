import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/", "**/node_modules/", "**/coverage/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["packages/extension/**/*.js"],
    languageOptions: {
      globals: { chrome: "readonly", document: "readonly", crypto: "readonly", window: "readonly", URL: "readonly", fetch: "readonly" },
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: { console: "readonly", process: "readonly", URL: "readonly" },
    },
  },
);
