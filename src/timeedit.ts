// Baut und prüft Zeiteinträge für time_log, ohne Netzzugriff. Alle Zeiten sind Unix-Sekunden.
import { instantsNear, toLocal, type Entry, type TaskLog } from "./timelog.js";

/** Ab dieser Dauer gilt ein Timer als vergessen. */
const FORGOTTEN = 10 * 3600;

/** Alle Zeitpunkte mit dieser Ortszeit, in der doppelten Stunde im Oktober zwei. Wirft, wenn es sie nicht gibt. */
function instantsOf(local: string, zone: string): number[] {
  const full = local.length === 16 ? `${local}:00` : local;
  const utc = Date.parse(`${full}Z`) / 1000;
  // Gültig ist, was wieder dieselbe Ortszeit ergibt.
  const hits = Number.isNaN(utc) ? [] : instantsNear(utc, zone).filter((t) => toLocal(t, zone).slice(0, 19) === full);
  if (hits.length === 0) throw new Error(`Diese Ortszeit gibt es nicht: ${local} (${zone})`);
  return hits;
}

/** "2026-12-22T09:00", Sekunden erlaubt. Wirft bei Zeiten, die es wegen der Umstellung nicht oder doppelt gibt. */
export function localToUnix(local: string, zone: string): number {
  const hits = instantsOf(local, zone);
  if (hits.length > 1) throw new Error(`Diese Ortszeit gibt es wegen der Zeitumstellung doppelt: ${local} (${zone})`);
  return hits[0]!;
}

/** Beginn eines vorhandenen Eintrags, wie aufgabe_anzeigen ihn ausgibt ("2026-12-23T14:03:27+01:00"). Ohne Versatz gilt Ortszeit. */
export function findStart(beginn: string, zone: string): number {
  const local = beginn.replace(/(Z|[+-]\d{2}:\d{2})$/, "");
  if (local !== beginn) {
    instantsOf(local, "UTC"); // Date.parse macht aus dem 30. Februar sonst den 2. März
    return Date.parse(beginn) / 1000;
  }
  const hits = instantsOf(local, zone);
  if (hits.length > 1) {
    throw new Error(`Diese Ortszeit gibt es wegen der Zeitumstellung doppelt. Bitte mit Versatz angeben: ${hits.map((t) => toLocal(t, zone)).join(" oder ")}`);
  }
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

/** Welche anderen Aufgaben als ownId die Zeit von entry belegen und von wann bis wann. Laufende Einträge zählen bis now, angrenzende nicht. */
export function findOverlaps(tasks: TaskLog[], ownId: unknown, entry: Entry, now: number) {
  return tasks
    .filter(({ task }) => task.id !== ownId)
    .flatMap(({ task, entries }) =>
      entries.map((e) => ({ task, from: Math.max(e.start, entry.start), to: Math.min(e.end ?? now, entry.end ?? now) })),
    )
    .filter((x) => x.from < x.to);
}

/**
 * Wirft, wenn der Beginn vor 1970 liegt, das Ende nicht nach dem Beginn oder eine Zeit in der Zukunft.
 * Eine aus old unveränderte Zeit darf in der Zukunft liegen, etwa ein von Invoice Ninja aufgerundetes Ende.
 */
export function checkEntry(entry: Entry, now: number, old?: Entry): void {
  const newInFuture = (time: number | null, before?: number | null) => time !== null && time > now && time !== before;
  // Solche Einträge kann parseLog nicht lesen, danach ließe sich keine Zeit der Aufgabe mehr ändern.
  if (entry.start <= 0) throw new Error("Der Beginn muss nach dem 1.1.1970, 00:00 Uhr UTC liegen.");
  if (entry.end !== null && entry.end <= entry.start) throw new Error("Das Ende muss nach dem Beginn liegen.");
  if (newInFuture(entry.start, old?.start) || newInFuture(entry.end, old?.end)) throw new Error("Die Zeit liegt in der Zukunft.");
}

/** Ersetzt old durch next. Geprüft werden nur geänderte Zeiten, damit sich ein Text auch bei einem ungewöhnlichen Eintrag korrigieren lässt. */
export function changeEntry(entries: Entry[], old: Entry, next: Entry, now: number): Entry[] {
  if (next.start === old.start && next.end === old.end) return entries.map((e) => (e === old ? next : e));
  if (old.end === null && next.end !== null) throw new Error("Der Timer dieses Eintrags läuft noch. Ein Ende setzt nur timer_stoppen.");
  checkEntry(next, now, old);
  return insertEntry(entries.filter((e) => e !== old), next);
}

/** Wirft bei einem laufenden Eintrag: Invoice Ninja hielte den Timer der Aufgabe sonst weiter für laufend. */
export function removeEntry(entries: Entry[], old: Entry): Entry[] {
  if (old.end === null) throw new Error("Der Timer dieses Eintrags läuft noch. Entfernen geht erst nach timer_stoppen.");
  return entries.filter((e) => e !== old);
}

/** Alle laufenden Einträge mit ihrer Aufgabe. */
export function findRunning(tasks: TaskLog[]) {
  return tasks.flatMap(({ task, entries }) => entries.filter((e) => e.end === null).map((entry) => ({ task, entry })));
}

/**
 * Beendet den laufenden Eintrag, ohne end jetzt. Ab 10 Stunden wirft es ohne end, damit ein vergessener Timer nicht in der Abrechnung landet.
 * Reicht er in einen später beginnenden Eintrag der Aufgabe, nennt der Fehler das späteste mögliche Ende.
 */
export function stopEntry(entries: Entry[], end: number | undefined, now: number, zone: string): { next: Entry[]; entry: Entry } {
  const running = entries.find((e) => e.end === null);
  if (!running) throw new Error("In dieser Aufgabe läuft kein Timer.");
  if (end === undefined && now - running.start >= FORGOTTEN) {
    throw new Error(`Der Timer läuft seit ${toLocal(running.start, zone)}, also 10 Stunden oder länger. Bitte den Nutzer fragen, wann er enden soll, und das als ende angeben.`);
  }
  const entry = { ...running, end: end ?? now };
  checkEntry(entry, now);
  const others = entries.filter((e) => e !== running);
  const nextStart = Math.min(...others.map((e) => e.start).filter((start) => start > running.start));
  if (nextStart < entry.end) {
    throw new Error(`Ab ${toLocal(nextStart, zone)} hat diese Aufgabe schon einen anderen Eintrag. Bitte den Nutzer fragen, wann der Timer enden soll, spätestens zu dieser Zeit, und das als ende angeben.`);
  }
  return { next: insertEntry(others, entry), entry };
}
