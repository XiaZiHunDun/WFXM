import js from "@eslint/js"
import tsPlugin from "@typescript-eslint/eslint-plugin"
import tsParser from "@typescript-eslint/parser"

const tsFiles = ["**/*.ts"]

export default [
  {
    ignores: ["dist/", "node_modules/", "vendor/", "coverage/", "**/*.tsbuildinfo", "hooks/"],
  },
  {
    files: tsFiles,
    rules: js.configs.recommended.rules,
  },
  ...tsPlugin.configs["flat/recommended"].map((config) => ({
    ...config,
    files: tsFiles,
  })),
  {
    files: tsFiles,
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: "module",
      parserOptions: {
        project: [
          "./packages/*/tsconfig.json",
          "./apps/*/tsconfig.json",
          "./apps/api/tsconfig.json",
          "./tests/**/tsconfig.json",
          "./tests/tsconfig.json",
          "./packages/persistence/tsconfig.json",
          "./packages/runtime/tsconfig.json",
          "./packages/adapters/tsconfig.json",
          "./cli/tsconfig.json",
          "./tsconfig.scripts.json",
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
    },
    rules: {
      "no-console": "warn",
      "no-debugger": "error",
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-throw-literal": "error",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-non-null-assertion": "warn",
      "@typescript-eslint/consistent-type-imports": [
        "warn",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
      "@typescript-eslint/consistent-type-exports": "warn",
      "@typescript-eslint/array-type": ["warn", { default: "array" }],
      "@typescript-eslint/prefer-readonly": "warn",
    },
  },
  {
    files: ["scripts/deploy/**/*.ts"],
    rules: {
      "no-console": "off",
    },
  },
  {
    // ports barrel 在 .cursorrules 中列为受保护文件，ESLint 10 迁移不自动改写其导出形态。
    files: ["packages/ports/src/index.ts"],
    rules: {
      "@typescript-eslint/consistent-type-exports": "off",
    },
  },
]
