/**
 * Process-level shutdown regressions for the Telegram extension
 * Zones: process lifecycle, telegram polling, shutdown cleanup
 * Verifies session shutdown releases or unrefs runtime handles so headless processes can exit
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PI_CLI_AVAILABLE = (() => {
  const result = spawnSync("pi", ["--version"], { stdio: "ignore" });
  return !result.error && result.status === 0;
})();

function runNodeScript(
  script: string,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; exitTimeoutMs?: number; observationPath?: string } = {},
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const startedAt = performance.now();
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  return new Promise((resolve, reject) => {
    let exitTimeout: ReturnType<typeof setTimeout> | undefined, failure: Error | undefined;
    const clearDeadlines = () => {
      clearTimeout(timeout);
      if (exitTimeout) clearTimeout(exitTimeout);
    };
    const fail = (deadline: "overall" | "exit") => {
      clearDeadlines();
      const phase = options.exitTimeoutMs === undefined ? "" : ` deadline=${deadline}`;
      failure ??= new Error(`Child process did not exit. elapsedMs=${Math.round(performance.now() - startedAt)}${phase} stdout=${stdout} stderr=${stderr}`);
      child.kill("SIGKILL");
    };
    const timeout = setTimeout(() => fail("overall"), options.timeoutMs ?? 20_000);
    timeout.unref?.();
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      // Cold import is not an exit stall; only the exact child checkpoint arms the stricter exit guard.
      if (options.exitTimeoutMs === undefined || exitTimeout ||
          child.exitCode !== null || child.signalCode !== null ||
          !/(?:^|\n)\[process-probe\] \{"role":"child","stage":"event-loop-drained",/.test(stderr)) return;
      exitTimeout = setTimeout(() => fail("exit"), options.exitTimeoutMs);
      exitTimeout.unref?.();
    });
    child.on("error", (error) => {
      clearDeadlines();
      failure ??= error;
    });
    child.on("close", (code, signal) => {
      clearDeadlines();
      if (failure) { appendSourceReadDiagnostic(failure, child.pid, options.observationPath); reject(failure); }
      else resolve({ code, signal, stdout, stderr });
    });
  });
}

/** Fixed stage names and resource types only; synchronous writes and exit listeners add no referenced timer or pipe. */
function processProbePrelude(role: "parent" | "child" | "loader"): string {
  return `
    import { writeSync as writeProcessProbe } from "node:fs";
    const processProbeStartedAt = performance.now();
    const traceProcessStage = (stage) => {
      try {
        const resources = process.getActiveResourcesInfo()
          .filter((name) => /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(name)).slice(0, 16);
        writeProcessProbe(2, "[process-probe] " + JSON.stringify({
          role: ${JSON.stringify(role)}, stage,
          elapsedMs: Math.round(performance.now() - processProbeStartedAt), resources,
        }) + "\\n");
      } catch { /* Diagnostics cannot change whether the child exits. */ }
    };
    process.once("beforeExit", () => traceProcessStage("before-exit"));
    process.once("exit", () => traceProcessStage("exit"));
    traceProcessStage("eval");
  `;
}

function piPrintModuleObserver(snapshotPath?: string): string {
  const watched = ["index.ts", "lib/extension.ts", "lib/pi.ts", "lib/skills.ts"].map((path, index) =>
    [pathToFileURL(join(REPO_ROOT, path)).href, ["entry", "root", "adapter", "skills"][index]]);
  const observedSources = readdirSync(join(REPO_ROOT, "lib")).filter(name => /^[a-z0-9-]+\.ts$/.test(name));
  const source = processProbePrelude("loader") + `
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import sourceFs from "node:fs";
    import { join as joinSourceProbe } from "node:path";
    import { pathToFileURL as sourceProbeUrl } from "node:url";
    const watched = new Map(${JSON.stringify(watched)}), seen = new Set();
    const watchedPaths = new Map(${JSON.stringify(watched.map(([url, name]) => [fileURLToPath(url!), name]))});
    const sourcePaths = new Map(${JSON.stringify(observedSources)}.map(name => [joinSourceProbe(${JSON.stringify(join(REPO_ROOT, "lib"))}, name), "source-" + name.slice(0, -3)]));
    const sourceUrls = new Map([...sourcePaths].map(([path, name]) => [sourceProbeUrl(path).href, name]));
    // One fixed-size scratch slot survives a killed importer without adding a timer or buffering source text.
    const snapshotFd = (() => { try { return ${JSON.stringify(snapshotPath ?? null)} === null ? undefined : sourceFs.openSync(${JSON.stringify(snapshotPath ?? null)}, "w", 0o600); } catch { return undefined; } })();
    if (snapshotFd !== undefined) process.once("exit", () => { try { sourceFs.closeSync(snapshotFd); } catch {} });
    const snapshot = stage => {
      if (snapshotFd === undefined) return;
      try { writeProcessProbe(snapshotFd, (JSON.stringify({ pid: process.pid, stage, elapsedMs: Math.round(performance.now() - processProbeStartedAt) }) + "\\n").padEnd(512, " "), 0, "utf8"); } catch {}
    };
    const once = stage => { if (!seen.has(stage)) { seen.add(stage); traceProcessStage(stage); } };
    // Public source reads also cover transpilers that do not enter Node's native module-load hook.
    const read = sourceFs.readFileSync;
    sourceFs.readFileSync = function (...args) {
      const path = args[0];
      const key = typeof path === "string" ? path : Buffer.isBuffer(path) ? path.toString() : undefined;
      const selected = key !== undefined ? watchedPaths.get(key) : path instanceof URL ? watched.get(path.href) : undefined;
      const tracked = selected ?? (key !== undefined ? sourcePaths.get(key) : path instanceof URL ? sourceUrls.get(path.href) : undefined);
      if (!tracked) return Reflect.apply(read, this, args);
      snapshot(tracked + "-read-entered"); if (selected) once(selected + "-read-entered");
      try { const result = Reflect.apply(read, this, args); snapshot(tracked + "-read-returned"); if (selected) once(selected + "-read-returned"); return result; }
      catch (error) { snapshot(tracked + "-read-rejected"); if (selected) once(selected + "-read-rejected"); throw error; }
    };
    syncBuiltinESMExports();
    registerHooks({
      load(url, context, nextLoad) {
        const selected = watched.get(url.split("?")[0]);
        if (!selected) return nextLoad(url, context);
        once(selected + "-load-entered");
        try {
          const result = nextLoad(url, context);
          once(selected + "-load-returned");
          return result;
        } catch (error) { once(selected + "-load-rejected"); throw error; }
      }
    });
    traceProcessStage("loader-ready");
  `;
  return "--import=data:text/javascript;base64," + Buffer.from(source).toString("base64");
}

async function waitForFileText(
  path: string,
  predicate: (text: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (predicate(text)) return text;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const text = await readFile(path, "utf8").catch(() => "");
  if (predicate(text)) return text;
  assert.fail(`Timed out waiting for ${path}. Current text: ${text}`);
}

function appendSourceReadDiagnostic(failure: Error, pid: number | undefined, path: string | undefined): void {
  if (!path) return;
  try {
    assert.ok(statSync(path).size <= 512);
    const observed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; stage?: unknown; elapsedMs?: unknown };
    assert.equal(observed.pid, pid);
    assert.ok(typeof observed.stage === "string" && /^[a-z0-9-]{1,100}-read-(?:entered|returned|rejected)$/.test(observed.stage));
    assert.ok(typeof observed.elapsedMs === "number" && Number.isSafeInteger(observed.elapsedMs) && observed.elapsedMs >= 0);
    failure.message += "\n[process-observation] " + JSON.stringify({ pid: observed.pid, stage: observed.stage, elapsedMs: observed.elapsedMs });
  } catch { failure.message += "\n[process-observation] unavailable"; }
}

function runPiPrint(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; startupTimeoutMs?: number; exitTimeoutMs?: number; observationPath?: string } = {},
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const child = spawn("pi", args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  return new Promise((resolve, reject) => {
    let failure: Error | undefined, exitTimeout: ReturnType<typeof setTimeout> | undefined;
    const clearDeadlines = () => { clearTimeout(total); clearTimeout(startup); if (exitTimeout) clearTimeout(exitTimeout); };
    const fail = (deadline: "startup" | "exit" | "overall") => {
      if (failure) return;
      failure = new Error(`pi -p did not exit. deadline=${deadline} stdout=${stdout} stderr=${stderr}`);
      clearDeadlines(); child.kill("SIGKILL");
    };
    const total = setTimeout(() => fail("overall"), options.timeoutMs ?? 35_000);
    const startup = setTimeout(() => fail("startup"), options.startupTimeoutMs ?? 30_000);
    total.unref?.(); startup.unref?.();
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      // Only the original SDK agent_end callback starts natural-exit verification; repeated diagnostics cannot renew it.
      if (failure || exitTimeout || child.exitCode !== null || child.signalCode !== null ||
          !/(?:^|\n)\[process-probe\] \{"role":"child","stage":"agent-end",/.test(stderr)) return;
      clearTimeout(startup);
      exitTimeout = setTimeout(() => fail("exit"), options.exitTimeoutMs ?? 5000);
      exitTimeout.unref?.();
    });
    child.on("error", (error) => { clearDeadlines(); failure ??= error; });
    child.on("close", (code, signal) => {
      clearDeadlines();
      if (failure) { appendSourceReadDiagnostic(failure, child.pid, options.observationPath); reject(failure); }
      else resolve({ code, signal, stdout, stderr });
    });
  });
}

async function createPiPrintFixtureExtension(tempDir: string): Promise<string> {
  const fixturePath = join(tempDir, "fixture-provider.ts");
  await writeFile(
    fixturePath,
    `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";\n` +
      `import { join } from "node:path";\n` +
      `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";\n\n` +
      // Module evaluation follows static imports; absence of this probe does not identify which import stalled.
      processProbePrelude("child") +
      `export default function (pi) {\n` +
      `  traceProcessStage("fixture-entered");\n` +
      `  const startupDelay = Number(process.env.PI_TELEGRAM_TEST_STARTUP_DELAY_MS ?? 0);\n` +
      `  if (startupDelay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startupDelay);\n` +
      `  pi.on("agent_end", () => { traceProcessStage("agent-end"); if (process.env.PI_TELEGRAM_TEST_RETAIN_AFTER_AGENT === "true") setInterval(() => traceProcessStage("agent-end"), 100); });\n` +
      `  pi.on("session_shutdown", () => { traceProcessStage("session-shutdown"); });\n` +
      `  const agentDir = process.env.PI_CODING_AGENT_DIR;\n` +
      `  if (process.env.PI_TELEGRAM_TEST_LOCK_MODE === "owner" && agentDir) {\n` +
      `    const ownersDir = join(agentDir, "tmp", "pi-telegram", "runtime");\n` +
      `    mkdirSync(ownersDir, { recursive: true });\n` +
      `    writeFileSync(join(ownersDir, "state.json"), JSON.stringify({ version: 2, profiles: { default: { transport: { pid: process.pid } } } }) + "\\n", { mode: 0o600 });\n` +
      `  }\n` +
      `  pi.on("resources_discover", () => { traceProcessStage("resources-discover"); });\n` +
      `  pi.on("session_start", (_event, ctx) => {\n` +
      `    traceProcessStage("session-start");\n` +
      `    const forcedMode = process.env.PI_TELEGRAM_TEST_CTX_MODE;\n` +
      `    if (forcedMode && ctx.mode === undefined) ctx.mode = forcedMode;\n` +
      `    const methodMarker = process.env.PI_TELEGRAM_TEST_METHOD_MARKER;\n` +
      `    if (methodMarker) appendFileSync(methodMarker, "session-mode:" + String(ctx.mode) + "\\n");\n` +
      `  });\n` +
      `  globalThis.fetch = async (input, init = {}) => {\n` +
      `    const method = String(input).split("/").at(-1);\n` +
      `    const methodMarker = process.env.PI_TELEGRAM_TEST_METHOD_MARKER;\n` +
      `    if (methodMarker) appendFileSync(methodMarker, method + "\\n");\n` +
      `    if (method === "deleteWebhook") return { json: async () => ({ ok: true, result: true }) };\n` +
      `    if (method === "sendChatAction") return { json: async () => ({ ok: true, result: true }) };\n` +
      `    if (method === "sendMessage") {\n` +
      `      const marker = process.env.PI_TELEGRAM_TEST_SEND_MARKER;\n` +
      `      if (marker) writeFileSync(marker, String(init.body ?? "") + "\\n");\n` +
      `      return { json: async () => ({ ok: true, result: { message_id: 100 } }) };\n` +
      `    }\n` +
      `    if (method === "getUpdates") {\n` +
      `      const signal = init.signal;\n` +
      `      return new Promise((_, reject) => {\n` +
      `        const abort = () => reject(new DOMException("stop", "AbortError"));\n` +
      `        if (signal?.aborted) { abort(); return; }\n` +
      `        signal?.addEventListener("abort", abort, { once: true });\n` +
      `      });\n` +
      `    }\n` +
      `    throw new Error("Unexpected Telegram API method: " + method);\n` +
      `  };\n` +
      `  pi.registerProvider("fixture", {\n` +
      `    name: "Fixture Provider", baseUrl: "http://fixture.local", apiKey: "fixture", api: "fixture-stream",\n` +
      `    models: [{ id: "echo", name: "Echo", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],\n` +
      `    streamSimple(model) {\n` +
      `      traceProcessStage("provider-entered");\n` +
      `      const stream = createAssistantMessageEventStream();\n` +
      `      queueMicrotask(() => {\n` +
      `        const output = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() };\n` +
      `        const text = "fixture ok";\n` +
      `        output.content.push({ type: "text", text: "" });\n` +
      `        stream.push({ type: "start", partial: output });\n` +
      `        stream.push({ type: "text_start", contentIndex: 0, partial: output });\n` +
      `        output.content[0].text = text;\n` +
      `        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });\n` +
      `        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });\n` +
      `        stream.push({ type: "done", reason: "stop", message: output });\n` +
      `        stream.end();\n` +
      `        traceProcessStage("provider-ended");\n` +
      `      });\n` +
      `      return stream;\n` +
      `    },\n` +
      `  });\n` +
      `  traceProcessStage("fixture-ready");\n` +
      `}\n`,
    "utf8",
  );
  return fixturePath;
}

async function createPiPrintAgentDir(
  config: Record<string, unknown>,
  locks: Record<string, unknown> = {},
): Promise<string> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-pi-print-"));
  await writeFile(
    join(agentDir, "telegram.json"),
    JSON.stringify(config, null, "\t") + "\n",
    "utf8",
  );
  const ownersDir = join(agentDir, "tmp", "pi-telegram", "runtime");
  await mkdir(ownersDir, { recursive: true });
  await writeFile(
    join(ownersDir, "state.json"),
    JSON.stringify({ version: 2, profiles: Object.fromEntries(Object.entries(locks).map(([profile, transport]) => [profile, { transport }])) }, null, "\t") + "\n",
    { encoding: "utf8", mode: 0o600 },
  );
  return agentDir;
}

async function runPiPrintWithTelegram(
  agentDir: string,
  fixtureExtension: string,
  env: NodeJS.ProcessEnv = {},
  timing: Pick<NonNullable<Parameters<typeof runPiPrint>[1]>, "timeoutMs" | "startupTimeoutMs" | "exitTimeoutMs"> = {},
) {
  const observationPath = join(agentDir, "source-read-observation.json");
  const result = await runPiPrint(
    [
      "-p",
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-session",
      "--extension",
      fixtureExtension,
      "--extension",
      join(REPO_ROOT, "index.ts"),
      "--provider",
      "fixture",
      "--model",
      "echo",
      "Say OK.",
    ],
    { ...timing, observationPath, env: { PI_CODING_AGENT_DIR: agentDir, ...env,
      NODE_OPTIONS: [env.NODE_OPTIONS ?? process.env.NODE_OPTIONS, piPrintModuleObserver(observationPath)].filter(Boolean).join(" "),
    } },
  );
  if (result.code === 0 && result.signal === null) assert.match(result.stderr, /\[process-probe\] \{"role":"child","stage":"agent-end",/);
  return result;
}

test("Process diagnostics preserve natural exit without keeping the child alive", async () => {
  const result = await runNodeScript(processProbePrelude("child"));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /\[process-probe\].*"stage":"eval"/);
  assert.match(result.stderr, /\[process-probe\].*"stage":"before-exit"/);
});

test("Pi startup module observer preserves actual cold imports and natural exit", async () => {
  assert.ok(Buffer.byteLength(piPrintModuleObserver()) < 24_000, "The probe must fit Windows' per-variable environment bound");
  const result = await runNodeScript(`await import(${JSON.stringify(new URL("../index.ts", import.meta.url).href)});`,
    { env: { NODE_OPTIONS: [process.env.NODE_OPTIONS, piPrintModuleObserver()].filter(Boolean).join(" ") } });
  assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null);
  const records = Array.from(result.stderr.matchAll(/\[process-probe\] (\{[^\n]+\})/g), match => JSON.parse(match[1]!));
  assert.ok(records.length <= 28);
  for (const stage of ["entry", "root", "adapter", "skills"]) {
    assert.equal(records.filter(row => row.stage === `${stage}-load-entered`).length, 1);
    assert.equal(records.filter(row => row.stage === `${stage}-load-returned`).length, 1);
  }
  assert.ok(records.every(row => row.role === "loader"));
  assert.doesNotMatch(result.stderr, /["'](?:url|path|specifier|source)["']\s*:/);
  assert.equal(records.at(-1)!.stage, "exit");
});

test("Pi startup observer preserves public source reads and native read rejection", async () => {
  const files = ["index.ts", "lib/extension.ts", "lib/pi.ts", "lib/skills.ts"].map(path => join(REPO_ROOT, path));
  const dir = await mkdtemp(join(tmpdir(), "pt-source-observation-")), observationPath = join(dir, "observation.json");
  try {
    const result = await runNodeScript(`
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";
      import { readFile } from "node:fs/promises";
      import { pathToFileURL } from "node:url";
      const files = ${JSON.stringify(files)};
      for (const [index, path] of files.slice(0, 3).entries()) {
        const input = index === 0 ? pathToFileURL(path) : index === 1 ? Buffer.from(path) : path;
        assert.deepEqual(readFileSync(input), await readFile(path));
      }
      const extraFile = ${JSON.stringify(join(REPO_ROOT, "lib/agent-messages.ts"))};
      assert.deepEqual(readFileSync(extraFile), await readFile(extraFile));
      assert.equal(JSON.parse(readFileSync(${JSON.stringify(observationPath)}, "utf8")).stage, "source-agent-messages-read-returned");
      assert.throws(() => readFileSync(files[3], "fixture-invalid-encoding"), { code: "ERR_INVALID_ARG_VALUE" });
      console.log("read-probe-pid:" + process.pid);
    `, { env: { NODE_OPTIONS: [process.env.NODE_OPTIONS, piPrintModuleObserver(observationPath)].filter(Boolean).join(" ") } });
    assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null);
    const records = Array.from(result.stderr.matchAll(/\[process-probe\] (\{[^\n]+\})/g), match => JSON.parse(match[1]!));
    assert.ok(records.length <= 28);
    for (const stage of ["entry", "root", "adapter"]) {
      assert.equal(records.filter(row => row.stage === `${stage}-read-entered`).length, 1);
      assert.equal(records.filter(row => row.stage === `${stage}-read-returned`).length, 1);
    }
    assert.equal(records.filter(row => row.stage === "skills-read-rejected").length, 1);
    assert.doesNotMatch(result.stderr, /["'](?:url|path|specifier|source)["']\s*:/);
    const observation = await readFile(observationPath, "utf8"), observed = JSON.parse(observation);
    assert.equal(Buffer.byteLength(observation), 512);
    assert.equal(observed.pid, Number(result.stdout.match(/read-probe-pid:(\d+)/)?.[1]));
    assert.equal(observed.stage, "skills-read-rejected");
    assert.deepEqual(Object.keys(observed).sort(), ["elapsedMs", "pid", "stage"]);
    assert.ok(Number.isSafeInteger(observed.elapsedMs) && observed.elapsedMs >= 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const evidence of ["valid", "foreign-pid", "malformed"] as const)
test(`Source-read diagnostics survive native kill without changing the first failure (${evidence})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-source-kill-")), path = join(dir, "observation.json");
  try {
    await assert.rejects(runNodeScript(`
      ${processProbePrelude("child")}
      import { readFileSync, writeFileSync } from "node:fs";
      readFileSync(${JSON.stringify(join(REPO_ROOT, "lib/agent-messages.ts"))});
      ${evidence === "foreign-pid" ? `writeFileSync(${JSON.stringify(path)}, JSON.stringify({ pid: process.pid + 1, stage: "source-agent-messages-read-returned", elapsedMs: 1 }));` : evidence === "malformed" ? `writeFileSync(${JSON.stringify(path)}, "private-fixture-payload");` : ""}
      traceProcessStage("event-loop-drained");
      setInterval(() => {}, 60_000);
    `, { timeoutMs: 5000, exitTimeoutMs: 1000, observationPath: path,
      env: { NODE_OPTIONS: [process.env.NODE_OPTIONS, piPrintModuleObserver(path)].filter(Boolean).join(" ") } }), (error: unknown) => {
      assert.ok(error instanceof Error); assert.match(error.message, /deadline=exit/);
      if (evidence === "valid") assert.match(error.message, /\[process-observation\] \{"pid":\d+,"stage":"source-agent-messages-read-returned","elapsedMs":\d+\}/);
      else assert.match(error.message, /\[process-observation\] unavailable/);
      assert.doesNotMatch(error.message, /private-fixture-payload/);
      return true;
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Process diagnostics identify an injected shutdown stall without exposing fixture secrets", async () => {
  await assert.rejects(
    runNodeScript(`
      ${processProbePrelude("child")}
      setInterval(() => {}, 60_000);
      traceProcessStage("shutdown-start");
    `, {
      timeoutMs: 3000,
      exitTimeoutMs: 1000,
      env: {
        PI_CODING_AGENT_DIR: "/private-fixture-path-not-for-diagnostics",
        PI_TELEGRAM_TEST_PROBE_SECRET: "private-fixture-token-not-for-diagnostics",
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Child process did not exit\. elapsedMs=\d+ deadline=overall/);
      assert.doesNotMatch(error.message, /private-fixture-(path|token)-not-for-diagnostics/);
      const samples = Array.from(error.message.matchAll(/\[process-probe\] (\{[^\n]+\})/g),
        (match) => JSON.parse(match[1]!) as { role: string; stage: string; elapsedMs: number; resources: string[] });
      assert.ok(samples.length >= 2 && samples.length <= 3, error.message);
      assert.equal(samples.at(-1)!.stage, "shutdown-start");
      assert.ok(samples.at(-1)!.resources.includes("Timeout"));
      for (const sample of samples) {
        assert.deepEqual(Object.keys(sample).sort(), ["elapsedMs", "resources", "role", "stage"]);
        assert.equal(sample.role, "child");
        assert.ok(Number.isSafeInteger(sample.elapsedMs) && sample.elapsedMs >= 0);
        assert.ok(sample.resources.length <= 16);
        assert.ok(sample.resources.every((name) => /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(name)));
      }
      return true;
    },
  );
});

test("Process exit deadline starts after the event-loop checkpoint, not during startup", async () => {
  await assert.rejects(runNodeScript(`
    ${processProbePrelude("child")}
    await new Promise(resolve => setTimeout(resolve, 1100));
    traceProcessStage("event-loop-drained");
    await new Promise(resolve => setTimeout(resolve, 4000));
  `, { timeoutMs: 15_000, exitTimeoutMs: 1000 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /deadline=exit/);
    assert.match(error.message, /"stage":"event-loop-drained"/);
    return true;
  });
});

test("Child process sharing the agent dir does not poll while parent owns Telegram lock", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-process-lock-"));
  const markerPath = join(tempDir, "telegram-methods.log");
  const stopPath = join(tempDir, "stop");
  const agentDir = await createPiPrintAgentDir({
    botToken: "123:abc",
    allowedUserId: 77,
    lastUpdateId: 0,
  });
  const extensionUrl = new URL("../index.ts", import.meta.url).href;
  const parentScript = `
    ${processProbePrelude("parent")}
    import { appendFileSync, existsSync } from "node:fs";
    import { join } from "node:path";

    const agentDir = process.env.PI_CODING_AGENT_DIR;
    const markerPath = process.env.PI_TELEGRAM_TEST_METHOD_MARKER;
    const stopPath = process.env.PI_TELEGRAM_TEST_STOP_PATH;
    const cwd = "/repo/parent-owner";
    const { setTestFetch } = await import(${JSON.stringify(new URL("./fixtures/shared.ts", import.meta.url).href)});
    const restoreFetch = setTestFetch(async (input, init = {}) => {
      const method = String(input).split("/").at(-1);
      appendFileSync(markerPath, "parent:" + method + "\\n");
      if (method === "getMe") return Response.json({ ok: true, result: { id: 123, username: "fixture_bot", has_topics_enabled: false } });
      if (method === "deleteWebhook" || method === "setMyCommands") {
        return Response.json({ ok: true, result: true });
      }
      if (method === "getUpdates") {
        const signal = init.signal;
        return new Promise((_, reject) => {
          const abort = () => reject(new DOMException("stop", "AbortError"));
          if (signal?.aborted) { abort(); return; }
          signal?.addEventListener("abort", abort, { once: true });
        });
      }
      throw new Error("Unexpected Telegram API method: " + method);
    });
    const handlers = new Map(), commands = new Map();
    const pi = {
      on: (event, handler) => handlers.set(event, handler),
      registerCommand: (name, command) => commands.set(name, command),
      registerTool: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
      sendUserMessage: () => {},
      getCommands: () => [],
      getThinkingLevel: () => "medium",
    };
    const extension = (await import(${JSON.stringify(extensionUrl)})).default;
    extension(pi);
    const ctx = {
      cwd,
      sessionManager: { getSessionId: () => "shutdown-parent" },
      hasUI: false,
      ui: {
        theme: { fg: (_token, text) => text },
        setStatus: () => {},
        notify: () => {},
      },
      isIdle: () => true,
      hasPendingMessages: () => false,
      abort: () => {},
    };
    traceProcessStage("session-start");
    await handlers.get("session_start")?.({}, ctx);
    await commands.get("telegram-connect").handler("", ctx);
    traceProcessStage("session-ready");
    const timer = setInterval(async () => {
      if (!existsSync(stopPath)) return;
      clearInterval(timer);
      traceProcessStage("shutdown-start");
      await handlers.get("session_shutdown")?.({}, ctx);
      restoreFetch();
      traceProcessStage("shutdown-done");
    }, 20);
    setTimeout(() => process.exit(2), 15_000).unref?.();
  `;
  const parent = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", parentScript],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        PI_TELEGRAM_TEST_METHOD_MARKER: markerPath,
        PI_TELEGRAM_TEST_STOP_PATH: stopPath,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let parentStderr = "";
  parent.stderr.setEncoding("utf8");
  parent.stderr.on("data", (chunk) => {
    parentStderr += chunk;
  });
  const parentExit = new Promise<{ code: number | null }>((resolve) => {
    parent.on("exit", (code) => resolve({ code }));
  });
  try {
    await waitForFileText(
      markerPath,
      (text) => text.includes("parent:getUpdates"),
      10_000,
    );
    const childScript = `
      ${processProbePrelude("child")}
      import { appendFileSync } from "node:fs";
      const markerPath = process.env.PI_TELEGRAM_TEST_METHOD_MARKER;
      const { setTestFetch } = await import(${JSON.stringify(new URL("./fixtures/shared.ts", import.meta.url).href)});
      const restoreFetch = setTestFetch(async (input) => {
        const method = String(input).split("/").at(-1);
        appendFileSync(markerPath, "child:" + method + "\\n");
        throw new Error("Non-owner attempted HTTP");
      });
      const handlers = new Map();
      const pi = {
        on: (event, handler) => handlers.set(event, handler),
        registerCommand: () => {},
        registerTool: () => {},
        getActiveTools: () => [],
        setActiveTools: () => {},
        sendUserMessage: () => {},
        getCommands: () => [],
        getThinkingLevel: () => "medium",
      };
      traceProcessStage("import-start");
      const extension = (await import(${JSON.stringify(extensionUrl)})).default;
      traceProcessStage("import-done");
      extension(pi);
      traceProcessStage("extension-ready");
      const ctx = {
        cwd: "/repo/parent-owner",
        sessionManager: { getSessionId: () => "shutdown-child" },
        hasUI: false,
        ui: {
          theme: { fg: (_token, text) => text },
          setStatus: () => {},
          notify: () => {},
        },
        isIdle: () => true,
        hasPendingMessages: () => false,
        abort: () => {},
      };
      traceProcessStage("session-start");
      await handlers.get("session_start")?.({}, ctx);
      traceProcessStage("session-ready");
      await new Promise((resolve) => setImmediate(resolve));
      restoreFetch();
      traceProcessStage("event-loop-drained");
    `;
    const child = await runNodeScript(childScript, {
      env: {
        PI_CODING_AGENT_DIR: agentDir,
        PI_TELEGRAM_TEST_METHOD_MARKER: markerPath,
      },
      // Linux and macOS traces exceeded five seconds before import completion.
      // Reuse the existing Windows total cap, but keep a strict post-checkpoint exit budget everywhere.
      timeoutMs: 15_000,
      exitTimeoutMs: 5_000,
    });
    const probeLines = child.stderr.split("\n").filter((line) => line.startsWith("[process-probe] "));
    if (probeLines.length) t.diagnostic(probeLines.join("\n"));
    assert.equal(child.code, 0, child.stderr);
    const methods = await readFile(markerPath, "utf8");
    assert.match(methods, /parent:getUpdates/);
    assert.doesNotMatch(methods, /child:getUpdates/);
  } finally {
    let parentError: unknown;
    try {
      await writeFile(stopPath, "stop", "utf8");
      const timeout = new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => {
          parent.kill("SIGKILL");
          reject(new Error(`Parent did not exit. stderr=${parentStderr}`));
        }, 10_000);
        timer.unref?.();
      });
      const { code } = await Promise.race([parentExit, timeout]);
      if (code !== 0)
        parentError = new Error(
          `Parent exited with ${code}. stderr=${parentStderr}`,
        );
    } catch (error) {
      parentError = error;
    }
    await rm(agentDir, { recursive: true, force: true });
    await rm(tempDir, { recursive: true, force: true });
    if (parentError) throw parentError;
  }
});

test("Direct Telegram tools refuse delivery from a non-owner process", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-direct-owner-"));
  const markerPath = join(tempDir, "telegram-methods.log");
  const attachmentPath = join(tempDir, "demo.txt");
  await writeFile(attachmentPath, "demo", "utf8");
  const agentDir = await createPiPrintAgentDir(
    {
      botToken: "123:abc",
      allowedUserId: 77,
      lastUpdateId: 0,
    },
    {
      default: {
        pid: process.pid,
        cwd: "/repo/live-owner",
      },
    },
  );
  const extensionUrl = new URL("../index.ts", import.meta.url).href;
  try {
    const script = `
      import { appendFileSync } from "node:fs";
      const markerPath = process.env.PI_TELEGRAM_TEST_METHOD_MARKER;
      const attachmentPath = process.env.PI_TELEGRAM_TEST_ATTACHMENT_PATH;
      globalThis.fetch = async (input) => {
        const method = String(input).split("/").at(-1);
        appendFileSync(markerPath, method + "\\n");
        return { json: async () => ({ ok: true, result: { message_id: 100 } }) };
      };
      const handlers = new Map();
      const tools = new Map();
      let activeTools = ["read"];
      const pi = {
        on: (event, handler) => handlers.set(event, handler),
        registerCommand: () => {},
        registerTool: (definition) => {
          tools.set(definition.name, definition);
          activeTools.push(definition.name);
        },
        getActiveTools: () => [...activeTools],
        setActiveTools: (names) => {
          activeTools = [...names];
        },
        sendUserMessage: () => {},
        getCommands: () => [],
        getThinkingLevel: () => "medium",
      };
      const extension = (await import(${JSON.stringify(extensionUrl)})).default;
      extension(pi);
      const ctx = {
        cwd: "/repo/non-owner",
        hasUI: false,
        ui: {
          theme: { fg: (_token, text) => text },
          setStatus: () => {},
          notify: () => {},
        },
        isIdle: () => true,
        hasPendingMessages: () => false,
        abort: () => {},
      };
      await handlers.get("session_start")?.({}, ctx);
      const failures = [];
      for (const [name, params] of [
        ["telegram_message", { text: "hello" }],
        ["telegram_attach", { paths: [attachmentPath] }],
      ]) {
        try {
          await tools.get(name)?.execute("tool-call", params);
          failures.push(name + ":unexpected-success");
        } catch (error) {
          failures.push(name + ":" + error.message);
        }
      }
      await handlers.get("session_shutdown")?.({}, ctx);
      console.log(failures.join("\\n"));
    `;
    const result = await runNodeScript(script, {
      env: {
        PI_CODING_AGENT_DIR: agentDir,
        PI_TELEGRAM_TEST_METHOD_MARKER: markerPath,
        PI_TELEGRAM_TEST_ATTACHMENT_PATH: attachmentPath,
      },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /telegram_message:\nTelegram direct delivery requires this Pi instance to own \/telegram-connect/,
    );
    assert.match(
      result.stdout,
      /telegram_attach:\nTelegram direct delivery requires this Pi instance to own \/telegram-connect/,
    );
    await assert.rejects(() => readFile(markerPath, "utf8"), {
      code: "ENOENT",
    });
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    await rm(tempDir, { recursive: true, force: true });
  }
});

test(
  "pi -p with Telegram extension and no active lock exits",
  { skip: !PI_CLI_AVAILABLE },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-pi-print-"));
    const fixtureExtension = await createPiPrintFixtureExtension(tempDir);
    const agentDir = await createPiPrintAgentDir({
      botToken: "123:abc",
      allowedUserId: 77,
      lastUpdateId: 0,
    });
    try {
      const result = await runPiPrintWithTelegram(agentDir, fixtureExtension);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.signal, null, result.stderr);
      assert.match(result.stdout, /fixture ok/);
      for (const stage of ["fixture-entered", "provider-entered", "exit"]) {
        assert.ok(result.stderr.includes(`"stage":"${stage}"`), result.stderr);
      }
    } finally {
      await rm(agentDir, { recursive: true, force: true });
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);

test(
  "pi -p with Telegram-owned lock stays passive and does not poll",
  { skip: !PI_CLI_AVAILABLE },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-pi-print-"));
    const fixtureExtension = await createPiPrintFixtureExtension(tempDir);
    const markerPath = join(tempDir, "telegram-methods.log");
    const agentDir = await createPiPrintAgentDir({
      botToken: "123:abc",
      allowedUserId: 77,
      lastUpdateId: 0,
    });
    try {
      const result = await runPiPrintWithTelegram(agentDir, fixtureExtension, {
        PI_TELEGRAM_TEST_CTX_MODE: "print",
        PI_TELEGRAM_TEST_LOCK_MODE: "owner",
        PI_TELEGRAM_TEST_METHOD_MARKER: markerPath,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.signal, null, result.stderr);
      assert.match(result.stdout, /fixture ok/);
      const methods = await readFile(markerPath, "utf8").catch(() => "");
      assert.doesNotMatch(methods, /deleteWebhook/);
      assert.doesNotMatch(methods, /getUpdates/);
    } finally {
      await rm(agentDir, { recursive: true, force: true });
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);

test(
  "pi -p with proactive config and Telegram-owned lock exits",
  { skip: !PI_CLI_AVAILABLE },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-pi-print-"));
    const fixtureExtension = await createPiPrintFixtureExtension(tempDir);
    const agentDir = await createPiPrintAgentDir({
      botToken: "123:abc",
      allowedUserId: 77,
      lastUpdateId: 0,
      assistant: { proactivePush: true },
    });
    try {
      const result = await runPiPrintWithTelegram(agentDir, fixtureExtension, {
        PI_TELEGRAM_TEST_LOCK_MODE: "owner",
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.signal, null, result.stderr);
      assert.match(result.stdout, /fixture ok/);
    } finally {
      await rm(agentDir, { recursive: true, force: true });
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);

test(
  "pi -p non-owner skips proactive Telegram result",
  { skip: !PI_CLI_AVAILABLE },
  async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "pi-telegram-pi-print-"));
    const fixtureExtension = await createPiPrintFixtureExtension(tempDir);
    const markerPath = join(tempDir, "send-marker.json");
    const agentDir = await createPiPrintAgentDir(
      {
        botToken: "123:abc",
        allowedUserId: 77,
        lastUpdateId: 0,
        assistant: { proactivePush: true },
      },
      {
        default: {
          pid: process.pid,
          cwd: "/repo/another-live-owner",
        },
      },
    );
    try {
      const result = await runPiPrintWithTelegram(agentDir, fixtureExtension, {
        PI_TELEGRAM_TEST_SEND_MARKER: markerPath,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.signal, null, result.stderr);
      assert.match(result.stdout, /fixture ok/);
      await assert.rejects(() => readFile(markerPath, "utf8"), {
        code: "ENOENT",
      });
    } finally {
      await rm(agentDir, { recursive: true, force: true });
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);

for (const retain of [false, true])
test(`Pi CLI exit guard starts after original work and cannot be renewed (retain=${retain})`, { skip: !PI_CLI_AVAILABLE }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-cli-exit-budget-"));
  const fixture = await createPiPrintFixtureExtension(dir), agentDir = await createPiPrintAgentDir({ botToken: "123:abc", allowedUserId: 77 });
  try {
    const run = runPiPrintWithTelegram(agentDir, fixture, {
      PI_TELEGRAM_TEST_STARTUP_DELAY_MS: "1500", PI_TELEGRAM_TEST_RETAIN_AFTER_AGENT: String(retain),
    }, { exitTimeoutMs: 1000 });
    if (retain) await assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /pi -p did not exit\. deadline=exit/);
      assert.ok((error.message.match(/"stage":"agent-end"/g)?.length ?? 0) > 1, "Repeated source checkpoints cannot renew the exit clock");
      return true;
    });
    else {
      const result = await run;
      assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null);
      assert.match(result.stdout, /fixture ok/);
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true });
  }
});

test("Extension session shutdown without active lock lets process exit", async () => {
  const extensionUrl = new URL("../index.ts", import.meta.url).href;
  const result = await runNodeScript(`
    import { mkdtemp, rm, writeFile } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join } from "node:path";

    const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-process-shutdown-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await writeFile(
      join(agentDir, "telegram.json"),
      JSON.stringify({ botToken: "123:abc", allowedUserId: 77, lastUpdateId: 0 }) + "\\n",
      "utf8",
    );
    const handlers = new Map();
    const pi = {
      on: (event, handler) => handlers.set(event, handler),
      registerCommand: () => {},
      registerTool: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
      sendUserMessage: () => {},
      getCommands: () => [],
      getThinkingLevel: () => "medium",
    };
    const extension = (await import(${JSON.stringify(extensionUrl)})).default;
    extension(pi);
    const ctx = {
      cwd: "/repo/process-shutdown-no-lock",
      hasUI: false,
      ui: {
        theme: { fg: (_token, text) => text },
        setStatus: () => {},
        notify: () => {},
      },
      isIdle: () => true,
      hasPendingMessages: () => false,
      abort: () => {},
    };
    await handlers.get("session_start")?.({}, ctx);
    await handlers.get("session_shutdown")?.({}, ctx);
    await rm(agentDir, { recursive: true, force: true });
  `);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null, result.stderr);
});

test("Extension session shutdown lets an active polling owner process exit", async () => {
  const extensionUrl = new URL("../index.ts", import.meta.url).href;
  const result = await runNodeScript(`
    import { mkdtemp, rm, writeFile } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join } from "node:path";

    const agentDir = await mkdtemp(join(tmpdir(), "pi-telegram-process-shutdown-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const cwd = "/repo/process-shutdown";
    await writeFile(
      join(agentDir, "telegram.json"),
      JSON.stringify({ botToken: "123:abc", allowedUserId: 77, lastUpdateId: 0 }) + "\\n",
      "utf8",
    );
    ${processProbePrelude("child")}
    const polling = Promise.withResolvers();
    let aborted = false;
    const { setTestFetch, waitForCondition } = await import(${JSON.stringify(new URL("./fixtures/shared.ts", import.meta.url).href)});
    const restoreFetch = setTestFetch(async (input, init = {}) => {
      const method = String(input).split("/").at(-1);
      if (method === "getMe") return Response.json({ ok: true, result: { id: 123, username: "fixture_bot", has_topics_enabled: false } });
      if (method === "deleteWebhook" || method === "setMyCommands") {
        return Response.json({ ok: true, result: true });
      }
      if (method === "getUpdates") {
        polling.resolve();
        const signal = init.signal;
        return new Promise((_, reject) => {
          const abort = () => { aborted = true; reject(new DOMException("stop", "AbortError")); };
          if (signal?.aborted) {
            abort();
            return;
          }
          signal?.addEventListener("abort", abort, { once: true });
        });
      }
      throw new Error("Unexpected Telegram API method: " + method);
    });

    const handlers = new Map(), commands = new Map();
    let activeTools = ["read"];
    const pi = {
      on: (event, handler) => handlers.set(event, handler),
      registerCommand: (name, command) => commands.set(name, command),
      registerTool: (definition) => {
        if (!activeTools.includes(definition.name)) activeTools.push(definition.name);
      },
      getActiveTools: () => [...activeTools],
      setActiveTools: (names) => {
        activeTools = [...names];
      },
      sendUserMessage: () => {},
      getCommands: () => [],
      getThinkingLevel: () => "medium",
    };
    const extension = (await import(${JSON.stringify(extensionUrl)})).default;
    extension(pi);
    const ctx = {
      cwd,
      sessionManager: { getSessionId: () => "shutdown-active" },
      hasUI: false,
      ui: {
        theme: { fg: (_token, text) => text },
        setStatus: () => {},
        notify: () => {},
      },
      isIdle: () => true,
      hasPendingMessages: () => false,
      abort: () => {},
    };
    await handlers.get("session_start")?.({}, ctx);
    await commands.get("telegram-connect").handler("", ctx);
    const deadline = setTimeout(() => polling.reject(new Error("No active poll before shutdown")), 5000);
    try {
      await polling.promise;
      if (aborted) throw new Error("Poll already aborted before shutdown");
      await handlers.get("session_shutdown")?.({}, ctx);
      // The loopback server observes the native socket close on its own turn.
      await waitForCondition(() => aborted);
    } finally {
      restoreFetch();
      clearTimeout(deadline);
      await rm(agentDir, { recursive: true, force: true });
    }
    traceProcessStage("event-loop-drained");
  `, { exitTimeoutMs: 3000 });

  assert.match(result.stderr, /"stage":"event-loop-drained"/);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null, result.stderr);
});
