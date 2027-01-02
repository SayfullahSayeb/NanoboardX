/**
 * lint-staged config for the pre-commit hook (see `.husky/pre-commit`).
 * Runs Prettier and ESLint on staged files only — fast and targeted, so
 * commits stay unblocked while formatting/lint drift is caught locally.
 * Full build/test/lint remain CI and manual gates.
 *
 * When a locale resource file is staged, also run the i18n parity check
 * (plain-Node and fast), so a half-translated locale cannot be committed.
 * The full usage report stays a manual command (`pnpm --filter web
 * i18n:report`) because it flags intentional dynamic keys.
 */
export default {
  "*.{ts,tsx}": ["prettier --write", "eslint --fix"],
  "*.{json,mjs,md,mdx}": ["prettier --write"],
  "apps/web/src/lib/i18n/locales/*.json": () =>
    "node apps/web/scripts/i18n-check.mjs",
};
