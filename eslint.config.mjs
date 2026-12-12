import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Stale compiled artifacts that sit next to the TypeScript sources they
    // were emitted from. Every import resolves to the `.ts` file explicitly,
    // so these are never executed - they only duplicate the source.
    "lib/timetable/**/*.js",
    // Throwaway encoding probes left behind while verifying the MongoDB
    // write path. They contain no logic.
    "lib/generation/_test_write.ts",
    "lib/generation/test_enc.ts",
  ]),
]);

export default eslintConfig;
