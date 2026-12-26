// Rechnet mit time_log aus Invoice Ninja, ohne Netzzugriff. Alle Zeiten sind Unix-Sekunden.
import type { Ninja } from "./tools/format.js";

/** end null = der Timer läuft */
export interface Entry {
  start: number;
  end: number | null;
  text: string;
  billable: boolean;
}

function timestamp(v: unknown): number {
  const x = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 0) throw new Error("Zeitdaten unlesbar");
  return x;
}

/**
 * Leer ergibt []. Unlesbares wirft. Fehlende Felder gelten wie in Task::calcDuration:
 * ohne Ende läuft der Eintrag, ohne viertes Feld ist er abrechenbar.
 */
export function parseLog(timeLog: unknown): Entry[] {
  let raw = timeLog;
  if (typeof raw === "string" && raw.trim()) {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error("Zeitdaten unlesbar");
    }
  }
  if (raw == null || raw === "") return [];
  if (!Array.isArray(raw)) throw new Error("Zeitdaten unlesbar");
  return raw.map((e: unknown) => {
    if (!Array.isArray(e)) throw new Error("Zeitdaten unlesbar");
    const start = timestamp(e[0]);
    if (start === 0) throw new Error("Zeitdaten unlesbar");
    return {
      start,
      end: e[1] ? timestamp(e[1]) || null : null,
      text: typeof e[2] === "string" ? e[2] : "",
      billable: e[3] == null || (Boolean(e[3]) && e[3] !== "0"),
    };
  });
}

/** Laufende Einträge zählen bis now. Ein Ende vor dem Beginn zählt wie in Invoice Ninja als 0. */
export function seconds(entry: Entry, now: number): number {
  return Math.max(0, (entry.end ?? now) - entry.start);
}

/** Ortszeit mit Versatz, z. B. 2026-12-23T14:03:27+01:00 */
export function toLocal(ts: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "longOffset",
  }).formatToParts(ts * 1000);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const offset = p.timeZoneName!.replace("GMT", "") || "+00:00";
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${offset}`;
}

export type Stand = "offen" | "im Entwurf" | "abgerechnet" | "unbekannt";

/** Abrechnungsstand einer Aufgabe. Braucht include=invoice. */
export function standOf(task: Ninja): { stand: Stand; hinweis?: string } {
  if (!task.invoice_id) return { stand: "offen" };
  const invoice = task.invoice as Ninja | undefined;
  if (!invoice?.id) return { stand: "unbekannt", hinweis: "Die Rechnung ist für den Server nicht sichtbar." };
  const status = String(invoice.status_id);
  if (invoice.is_deleted) return { stand: "offen", hinweis: "Die Rechnung ist gelöscht." };
  if (status === "5") return { stand: "offen", hinweis: "Die Rechnung ist storniert." };
  if (status === "6") return { stand: "offen", hinweis: "Die Rechnung ist rückgängig gemacht." };
  return { stand: status === "1" ? "im Entwurf" : "abgerechnet" };
}
