// Optional: conventional-commit linting (release-please derives versions from these).
//   npx --yes @commitlint/cli@19 --config commitlint.config.mjs --from origin/main
export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "scope-enum": [1, "always", ["core", "cli", "mcp", "extension", "docs", "ci", "deps", "release"]],
    "subject-case": [0],
    "body-max-line-length": [0],
  },
};
