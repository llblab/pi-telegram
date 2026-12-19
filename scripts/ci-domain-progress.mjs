/** Body-free file boundaries beside the native domain reporter. Zones: CI, test reporting */
import { basename, dirname, resolve } from "node:path";

export default async function* domainProgress(events) {
  const root = resolve("tests"), active = new Map();
  for await (const { type, data } of events) {
    if (type !== "test:dequeue" && type !== "test:complete" && type !== "test:summary") continue;
    if (typeof data?.file !== "string" || dirname(data.file) !== root) continue;
    const file = basename(data.file);
    if (!/^[\w.-]+\.test\.ts$/u.test(file)) continue;
    const wrapper = data.nesting === 0 && data.line === 1 && data.column === 1 &&
      typeof data.name === "string" && resolve(data.name) === data.file;
    // Dequeue precedes module initialization. A summary can precede a stuck native handle.
    let phase, details = {};
    if (wrapper && type === "test:dequeue") {
      active.set(file, { failed: false });
      phase = "dequeued";
    } else if (active.has(file)) {
      if (type === "test:summary") phase = "summary";
      else if (wrapper && type === "test:complete") {
        active.delete(file);
        phase = "file-complete";
        if (Number.isFinite(data.details?.duration_ms)) details.ms = Math.round(data.details.duration_ms);
        if (typeof data.details?.passed === "boolean") details.passed = data.details.passed;
      } else if (type === "test:complete" && data.details?.passed === false &&
        (data.skip === undefined || data.skip === false) && (data.todo === undefined || data.todo === false) && !active.get(file).failed) {
        active.get(file).failed = true;
        phase = "first-failure";
        if (Number.isSafeInteger(data.line)) details.line = data.line;
      }
    }
    if (phase) yield `ci-domain:${JSON.stringify({ file, phase, ...details })}\n`;
  }
}
