import next from "eslint-config-next/core-web-vitals";
import ts from "eslint-config-next/typescript";
export default [
  ...next,
  ...ts,
  {
    ignores: [
      ".pgdata/**",
      "drizzle/**",
      "test-results/**",
      "playwright-report/**",
    ],
  },
];
