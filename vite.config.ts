import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import packageJson from "./package.json" with { type: "json" };
import tauriConfig from "./src-tauri/tauri.conf.json" with { type: "json" };

const desktop = Boolean(process.env["TAURI_ENV_PLATFORM"]);
const appVersion = packageJson.version;

const basePath = process.env["BASE_PATH"];
const csvParser = process.env["ESXTOP_CSV_PARSER"] ?? "wasm";
if (!["js", "bytes", "wasm"].includes(csvParser)) {
  throw new Error("ESXTOP_CSV_PARSER must be js, bytes or wasm");
}
const loadCsvWasm = () => {
  const prebuilt = process.env["ESXTOP_CSV_WASM_PATH"];
  if (prebuilt) return readFileSync(prebuilt, "base64");

  // Outside Docker, let Cargo check the source and reuse its release build.
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "--target-dir",
      "target",
    ],
    { cwd: "wasm-csv", stdio: "inherit" },
  );
  return readFileSync("wasm-csv/target/wasm32-unknown-unknown/release/esxtop_csv.wasm", "base64");
};
const csvWasm = csvParser === "wasm" ? loadCsvWasm() : "";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  // Tauri CSP blocks dynamic code generation in the standard WebGL bundle.
  resolve: {
    alias: desktop
      ? { "plotly.js-dist-min": "plotly.js-strict-dist-min" }
      : {},
  },
  preview: {
    headers: desktop ? { "Content-Security-Policy": tauriConfig.app.security.csp } : {},
  },
  base: basePath ?? "",
  build: {
    cssMinify: false,
  },
  test: {
    include: ["src/**/*.test.ts", "perf/**/*.test.ts", "scripts/**/*.test.ts"],
  },
  // アプリケーションコード内で参照できるように環境変数を定義
  define: {
    __ESXTOP_CSV_PARSER__: JSON.stringify(csvParser),
    __ESXTOP_CSV_WASM__: JSON.stringify(csvWasm),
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
