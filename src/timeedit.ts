// Baut und prüft Zeiteinträge für time_log, ohne Netzzugriff. Alle Zeiten sind Unix-Sekunden.
import { offsetAt, toLocal, type Entry } from "./timelog.js";

const DAY = 86_400;

/** "2026-12-22T09:00", Sekunden erlaubt. Wirft bei Zeiten, die es wegen der Umstellung nicht oder doppelt gibt. */
export function localToUnix(local: string, zone: string): number {
  const full = local.length === 16 ? `${local}:00` : local;
  const utc = Date.parse(`${full}Z`) / 1000;
  // Um eine Umstellung herum gilt der Versatz vom Vortag oder vom Folgetag. Gültig ist, was wieder dieselbe Ortszeit ergibt.
  const hits = Number.isNaN(utc)
    ? []
    : [...new Set([utc - DAY, utc + DAY].map((near) => utc - offsetAt(near, zone)))].filter((t) => toLocal(t, zone).slice(0, 19) === full);
  if (hits.length === 0) throw new Error(`Diese Ortszeit gibt es nicht: ${local} (${zone})`);
  if (hits.length > 1) throw new Error(`Diese Ortszeit gibt es wegen der Zeitumstellung doppelt: ${local} (${zone})`);
  return hits[0]!;
}

/** [[start, ende oder 0, text, abrechenbar], …] als JSON, alle vier Felder. */
export function serializeLog(entries: Entry[]): string {
  return JSON.stringify(entries.map((e) => [e.start, e.end ?? 0, e.text, e.billable]));
}

/** Ob beide Listen gleich gespeichert würden. */
export function sameLog(a: Entry[], b: Entry[]): boolean {
  return serializeLog(a) === serializeLog(b);
}

/** Fügt nach Beginn sortiert ein, weil ein laufender Eintrag in Invoice Ninja der letzte sein muss. Wirft bei Überschneidung, angrenzen darf er. */
export function insertEntry(entries: Entry[], entry: Entry): Entry[] {
  const end = (e: Entry) => e.end ?? Infinity;
  if (entries.some((e) => entry.start < end(e) && e.start < end(entry))) {
    throw new Error("Die Zeit überschneidet sich mit einem vorhandenen Eintrag dieser Aufgabe. aufgabe_anzeigen nennt alle Einträge.");
  }
  return [...entries, entry].sort((a, b) => a.start - b.start);
}

/** Wirft, wenn das Ende nicht nach dem Beginn oder in der Zukunft liegt. */
export function checkEntry(entry: Entry, now: number): void {
  if (entry.end !== null && entry.end <= entry.start) throw new Error("Das Ende muss nach dem Beginn liegen.");
  if ((entry.end ?? entry.start) > now) throw new Error("Die Zeit liegt in der Zukunft.");
}
