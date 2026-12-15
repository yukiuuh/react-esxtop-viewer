import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkCsvZip } from "./lib/check-csv-zip";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const linux = process.platform === "linux";
if (!process.argv[2]) throw new Error("Expected the Tauri executable path");
const application = resolve(process.argv[2]);
const directory = await mkdtemp(join(tmpdir(), "esxtop-"));
const diagnostics = resolve("artifacts/desktop");
await mkdir(diagnostics, { recursive: true });
const log = (message: string) => {
  const line = new Date().toISOString() + " " + message;
  console.log(line);
  appendFileSync(join(diagnostics, "webdriver.log"), line + "\n");
};

const processes: ChildProcess[] = [];
let startupError: Error | undefined;
function launch(binary: string, args: string[], env = process.env) {
  const child = spawn(binary, args, { stdio: "inherit", detached: linux, env });
  processes.push(child);
  log(`Started ${binary} (pid ${child.pid})`);
  child.on("error", (error) => {
    startupError = error;
    log(error.message);
  });
  child.on("exit", (code, signal) => {
    const message = `${binary} exited (code ${code}, signal ${signal})`;
    log(message);
    startupError = new Error(message);
  });
}

let session = "";
async function request(path: string, body?: Json, method = "POST"): Promise<Json> {
  const timeout = path === "/session" ? 75000 : 30000;
  const start = Date.now();
  const label = method + " " + (session ? path.replace(session, "/session") : path);
  log(label);
  const response = await fetch("http://127.0.0.1:4444" + path, {
    method,
    body: JSON.stringify(body) ?? null,
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(timeout),
  }).catch((cause: Error) => {
    throw new Error(`${label} failed after ${Date.now() - start} ms: ${cause.message}`);
  });
  log(`${label} HTTP ${response.status} in ${Date.now() - start} ms`);
  const result = (await response.json()) as Json;
  if (!result || typeof result !== "object" || !("value" in result))
    throw new Error("Invalid WebDriver response");
  const value = result["value"];
  if (value === undefined) throw new Error("No WebDriver value");
  if (!response.ok) throw new Error(JSON.stringify(value));
  return value;
}
const run = (script: string, ...args: (string | number)[]) =>
  request(session + "/execute/sync", {
    script: 'const id = name => document.querySelector("[data-testid="+name+"]"); ' + script,
    args,
  });

async function waitFor(label: string, check: () => boolean | Promise<Json>, timeout = 15000) {
  const end = Date.now() + timeout;
  log("Waiting for " + label);
  do {
    if (startupError) throw startupError;
    if (await check()) return;
    await delay(150);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + label);
}
const click = async (name: string) => {
  await waitFor(name, () => run("return !!id(arguments[0]) && !id(arguments[0]).disabled", name));
  await run("id(arguments[0]).click()", name);
};
const header = '"Timestamp","\\\\Host\\CPU\\Usage"';
const rows = [0, 2, 4, 6].map((n) => '"03/17/2026 09:00:0' + n + '","' + n + '"');
const csv = (start: number) => [header, ...rows.slice(start), ""].join("\r\n");
async function load(name: string, count: number) {
  const path = join(directory, name);
  await writeFile(path, csv(0));
  const input = await request(session + "/element", {
    using: "css selector",
    value: "[data-testid=file-input]",
  });
  const key = "element-6066-11e4-a52e-4f735466cecf";
  if (!input || typeof input !== "object" || !(key in input) || typeof input[key] !== "string") {
    throw new Error("Missing file input");
  }
  await request(session + "/element/" + input[key] + "/value", { text: path });
  await waitFor(name, () =>
    run("return id('file-status')?.textContent").then((text) => text === count + " loaded"),
  );
}
const xdo = (...args: string[]) =>
  execFileSync("xdotool", args, { timeout: 3000, stdio: "pipe" }).toString();
async function save(file: string, verify: (data: Buffer) => void) {
  const path = join(directory, file);
  await waitFor("native save dialog", () => {
    try {
      return /^Save File$/i.test(xdo("getactivewindow", "getwindowname").trim());
    } catch {
      // Openbox can briefly have no active window while GTK opens a dialog.
      return false;
    }
  });
  xdo("key", "ctrl+a");
  xdo("type", "--delay", "3", "--", path);
  xdo("key", "Return");
  let bytes = Buffer.alloc(0);
  await waitFor(file, async () => {
    const next = await readFile(path).catch(() => undefined);
    if (next?.length && next.equals(bytes)) return true;
    if (next) bytes = next;
    return false;
  });
  verify(bytes);
  console.log("Verified", file);
}

async function startDesktop(): Promise<Json> {
  if (linux) {
    launch("tauri-driver", []);
    return { "tauri:options": { application } };
  }
  const driver = process.argv[3];
  if (!driver || process.platform !== "win32") throw new Error("Expected an EdgeDriver executable");
  // Start WebView2 separately so app startup and driver attachment can fail independently.
  const port = process.env["E2E_DEBUG_PORT"] ?? "9222";
  const address = "127.0.0.1:" + port;
  launch(application, [], {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: join(directory, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
  });
  await waitFor(
    "WebView2 page",
    async () => {
      const response = await fetch("http://" + address + "/json/list", {
        signal: AbortSignal.timeout(1500),
      }).catch(() => null);
      if (!response?.ok) return false;
      const targets = (await response.json()) as Json;
      return (
        Array.isArray(targets) &&
        targets.some((t) => t && typeof t === "object" && "type" in t && t["type"] === "page")
      );
    },
    45000,
  );
  launch(resolve(driver), [
    "--port=4444",
    "--verbose",
    "--log-path=" + join(diagnostics, "edgedriver.log"),
  ]);
  return { browserName: "webview2", "ms:edgeOptions": { debuggerAddress: address } };
}

try {
  const alwaysMatch = await startDesktop();
  await waitFor("WebDriver", () =>
    fetch("http://127.0.0.1:4444/status", { signal: AbortSignal.timeout(1500) }).then(
      (r) => r.ok,
      () => false,
    ),
  );
  const created = await request("/session", { capabilities: { alwaysMatch } });
  if (
    !created ||
    typeof created !== "object" ||
    !("sessionId" in created) ||
    typeof created["sessionId"] !== "string"
  )
    throw new Error("Missing WebDriver session");
  session = "/session/" + created["sessionId"];
  await waitFor("startup", () => run("return !!id('file-input')"));
  await load("first.csv", 1);
  await waitFor("metric", () =>
    run(`
    const leaf = document.querySelector('[data-field-index="1"]');
    if (leaf) {leaf.querySelector("span").click(); return true;}
    const row = [...document.querySelectorAll('[data-testid=metric-row]')].find(item=>item.expandable && !item.expanded);
    row?.shadowRoot.querySelector("cds-button-expand")?.click();
    return false;
  `),
  );
  const plot = (count: number) =>
    waitFor(count + " plot points", () =>
      run(
        `
    const graph = document.querySelector(".plotly-chart");
    return !!graph?.querySelector(".main-svg") && graph.data[0]?.x.length === arguments[0];
  `,
        count,
      ),
    );
  await plot(4);
  assert.ok(await run("return id('export-csv').disabled"));
  await click("slice-action");
  await waitFor("start time", () => run("return !!id('start-time')"));
  await run(`
    const input=id("start-time");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"09:00:02");
    input.dispatchEvent(new Event("input",{bubbles:true}));
  `);
  await click("slice-apply");
  await plot(3);
  assert.equal(await run("return id('export-csv').disabled"), false);
  console.log("Verified chart and slice");
  if (linux) {
    await click("export-csv");
    await save("slice.csv", (bytes) => assert.deepEqual(bytes, Buffer.from(csv(1))));
    await run("document.querySelector('[data-title=\"Export PNG\"]').click()");
    await save("chart.png", (bytes) => {
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.ok(bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0);
      assert.equal(bytes.subarray(-8, -4).toString(), "IEND");
    });
    await load("second.csv", 2);
    await click("export-csv");
    await waitFor("file selection", () => run("return !!id('csv-all')"));
    await run("if(!id('csv-all').checked) id('csv-all').click()");
    await waitFor("ZIP selection", () =>
      run("return id('csv-confirm')?.textContent.includes('ZIP')"),
    );
    await click("csv-confirm");
    await save("all.zip", (bytes) =>
      checkCsvZip(bytes, { "first.csv": Buffer.from(csv(1)), "second.csv": Buffer.from(csv(0)) }),
    );
  }
} catch (error) {
  log(String(error));
  if (session) {
    await run("return document.body.innerText").then(console.log).catch(console.error);
    await request(session + "/screenshot", undefined, "GET")
      .then(async (data) => {
        if (typeof data === "string")
          await writeFile("artifacts/desktop/failure.png", data, "base64");
      })
      .catch(console.error);
  }
  throw error;
} finally {
  if (session) await request(session, undefined, "DELETE").catch(console.error);
  for (const child of processes.reverse()) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    try {
      if (linux) process.kill(-child.pid, "SIGTERM");
      else execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
    } catch (error) {
      log(String(error));
    }
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
