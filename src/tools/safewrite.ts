// Schutz für Schreibzugriffe: nacheinander statt gleichzeitig, und ein unklarer Ausgang wird benannt.
import { NinjaError } from "../ninja.js";
import { AnswerError } from "./format.js";

/** Ob Invoice Ninja die Anfrage klar abgelehnt hat. Sonst kann sie trotz Fehler ausgeführt sein. */
const rejected = (e: unknown) => e instanceof NinjaError && e.status !== undefined && e.status >= 300 && e.status < 500;

/**
 * Führt einen Schreibzugriff aus. Eine klare Ablehnung bleibt unverändert. Sonst kann er trotz Fehler gespeichert sein:
 * Der Aufrufer bekommt answer, ins Serverlog geht nur der Grund. Wiederholt wird nichts.
 */
export async function writeOnce<T>(write: () => Promise<T>, answer: (reason: string) => string): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (rejected(e)) throw e;
    const reason = (e as Error).message;
    throw new AnswerError(reason, answer(reason));
  }
}

/** Letzter Vorgang je Schlüssel: die ID einer Aufgabe oder ein fester Name. Auf Modulebene, weil je Anfrage ein neuer MCP-Server entsteht. */
const queue = new Map<string, Promise<void>>();

/** Führt Vorgänge mit demselben Schlüssel nacheinander aus, auch wenn der vorige gescheitert ist. */
export function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const result = (queue.get(key) ?? Promise.resolve()).then(run);
  const done = result.then(() => {}, () => {}).then(() => {
    if (queue.get(key) === done) queue.delete(key);
  });
  queue.set(key, done);
  return result;
}

/** Wie inTurn, aber für mehrere Schlüssel zugleich. Die feste Reihenfolge verhindert, dass zwei Vorgänge aufeinander warten. */
export function inTurnAll<T>(keys: string[], run: () => Promise<T>): Promise<T> {
  return [...new Set(keys)].sort().reduceRight<() => Promise<T>>((next, key) => () => inTurn(key, next), run)();
}
