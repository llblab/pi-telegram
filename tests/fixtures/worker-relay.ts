/** Observe the Worker’s actual relay ACK on the native socket. Zones: telegram, tests. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getEnvironmentData } from "node:worker_threads";
import type { TelegramBusEnvelope, TelegramBusPreparedCommandSource } from "../../lib/bus.ts";

export const relayDirectory = "pi-telegram:test-relay-directory";

type RelayObservation = Extract<TelegramBusEnvelope, { kind: "bus.ack" }> |
  Pick<Exclude<TelegramBusEnvelope, { kind: "bus.ack" }>, "kind">;

export function observeHeldRelay(parse: (line: string) => RelayObservation | undefined,
  dir = getEnvironmentData(relayDirectory)) {
  if (typeof dir !== "string") return;
  const write = Socket.prototype.write;
  const heldPath = join(dir, "test-late-ack-held"), relayedPath = join(dir, "test-late-ack-relayed");
  // The outer receive fence alone cannot distinguish a positive ACK from a relay timeout.
  Socket.prototype.write = function (this: Socket, chunk: unknown, ...args: unknown[]) {
    const result = Reflect.apply(write, this, [chunk, ...args]);
    if (typeof chunk !== "string" || !existsSync(heldPath) || existsSync(relayedPath)) return result;
    const ack = parse(chunk);
    if (ack?.kind === "bus.ack") {
      const held = JSON.parse(readFileSync(heldPath, "utf8"));
      if (ack.requestId === held.requestId) {
        writeFileSync(relayedPath + ".tmp", JSON.stringify({
          requestId: ack.requestId, ok: ack.ok, exactReceipt: ack.ok && isDeepStrictEqual(ack.result, held.result),
        }));
        renameSync(relayedPath + ".tmp", relayedPath);
      }
    }
    return result;
  } as typeof write;
  return () => { Socket.prototype.write = write; };
}

/** Receiver-side observer for authenticated leader.forwardMessage source proofs. Zones: telegram, tests. */
export function observeForwardSourceProofs(
  parse: typeof import("../../lib/bus.ts").parseTelegramBusEnvelope,
  isAuthorized: typeof import("../../lib/bus.ts").isTelegramBusEnvelopeAuthorized,
  getAuthSecret: () => string | undefined,
  onForward: (sources: readonly TelegramBusPreparedCommandSource[] | undefined) => void = () => {},
) {
  const emit = Socket.prototype.emit;
  const buffers = new WeakMap<Socket, string>();
  const frames: Array<readonly TelegramBusPreparedCommandSource[] | undefined> = [];
  const failures: string[] = [];
  const attemptedAcks: boolean[] = [];
  const patch = function (this: Socket, event: string | symbol, ...args: unknown[]) {
    try {
      if (event === "data" && typeof args[0] === "string") {
        const buffer = (buffers.get(this) ?? "") + args[0];
        const lines = buffer.split("\n");
        buffers.set(this, lines.pop() ?? "");
        for (const line of lines) {
          const envelope = parse(line);
          if (envelope?.kind !== "leader.forwardMessage") continue;
          const secret = getAuthSecret();
          if (!secret || !isAuthorized(envelope, secret)) continue;
          const sources = envelope.preparedSources?.map(source => ({
            updateId: source.updateId,
            sourceSha256: source.sourceSha256,
            journalBindingKey: source.journalBindingKey,
          }));
          frames.push(sources);
          try {
            const write = this.write;
            this.write = function (this: Socket, chunk: unknown, ...args: unknown[]) {
              const result = Reflect.apply(write, this, [chunk, ...args]);
              try {
                const ack = typeof chunk === "string" && parse(chunk);
                if (ack && ack.kind === "bus.ack" && ack.requestId === envelope.requestId) {
                  attemptedAcks.push(ack.ok);
                  this.write = write;
                }
              } catch { failures.push("Could not observe forwarding ACK"); }
              return result;
            } as typeof write;
            onForward(sources);
          } catch (error) {
            // Assertions outside the callback report failures; native bus delivery stays untouched.
            if (!failures.length) failures.push(error instanceof Error ? error.message : "onForward failed");
          }
        }
      }
    } catch {
      // Observation must never alter native bus delivery or the accepted envelope.
    }
    return Reflect.apply(emit, this, [event, ...args]);
  } as unknown as typeof emit;
  Socket.prototype.emit = patch;
  return {
    frames,
    attemptedAcks,
    failures,
    restore() {
      if (Socket.prototype.emit === patch) Socket.prototype.emit = emit;
    },
  };
}
