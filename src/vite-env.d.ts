/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_VERSION: string;
  readonly VITE_ESXTOP_PERF?: string;
  readonly VITE_ESXTOP_PERF_BUILD_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __ESXTOP_CSV_PARSER__: "js" | "bytes" | "wasm";
declare const __ESXTOP_CSV_WASM__: string;
