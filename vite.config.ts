import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import packageJson from "./package.json" with { type: "json" };

const appVersion = packageJson.version;

const basePath = process.env["BASE_PATH"];

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  base: basePath ?? "",
  build: {
    cssMinify: false,
  },
  test: {
    include: ["src/**/*.test.ts", "perf/**/*.test.ts", "scripts/**/*.test.ts"],
  },
  // アプリケーションコード内で参照できるように環境変数を定義
  define: {
    "import.meta.env.VITE_APP_VERSION": JSON.stringify(appVersion),
  },
  lint: {
    ignorePatterns: ["dist/**", "src-tauri/gen/**"],
    options: {
      typeAware: true,
    },
    rules: {
      "typescript/no-explicit-any": "error",
      "typescript/ban-ts-comment": "error",
      "typescript/no-unsafe-assignment": "error",
      "typescript/no-unsafe-argument": "error",
      "typescript/no-unsafe-call": "error",
      "typescript/no-unsafe-member-access": "error",
      "typescript/no-unsafe-return": "error",
    },
  },
});
