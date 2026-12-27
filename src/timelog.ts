// Rechnet mit time_log aus Invoice Ninja, ohne Netzzugriff. Alle Zeiten sind Unix-Sekunden.
import type { Ninja } from "./tools/format.js";

/** end null = der Timer läuft */
export interface Entry {
  start: number;
  end: number | null;
  text: string;
  billable: boolean;
}

/** Aufgabe mit ihren gelesenen Zeiten */
export interface TaskLog {
  task: Ninja;
  entries: Entry[];
}

function timestamp(v: unknown): number {
  const x = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 0) throw new Error("Zeitdaten unlesbar");
  return x;
}

/** Rohe Einträge aus time_log. Leer ergibt [], Unlesbares wirft. */
function rawEntries(timeLog: unknown): unknown[][] {
  let raw = timeLog;
  if (typeof raw === "string" && raw.trim()) {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error("Zeitdaten unlesbar");
    }
  }
  if (raw == null || raw === "") return [];
  if (!Array.isArray(raw) || !raw.every(Array.isArray)) throw new Error("Zeitdaten unlesbar");
  return raw;
}

/**
 * Leer ergibt []. Unlesbares wirft. Fehlende Felder gelten wie in Task::calcDuration:
 * ohne Ende läuft der Eintrag, ohne viertes Feld ist er abrechenbar.
 */
export function parseLog(timeLog: unknown): Entry[] {
  return rawEntries(timeLog).map((e) => {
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

/** Wie parseLog, wirft aber auch, wenn beim Zurückschreiben Angaben verloren gingen, die Entry nicht kennt. */
export function parseLogForChange(timeLog: unknown): Entry[] {
  if (rawEntries(timeLog).some((e) => e.length > 4 || (e[2] != null && typeof e[2] !== "string"))) {
    throw new Error("Die Zeiten dieser Aufgabe haben ein unerwartetes Format, beim Ändern gingen Angaben verloren. Sie lassen sich nur in der Weboberfläche ändern.");
  }
  return parseLog(timeLog);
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

export const BILLING_TYPES = ["Time & Material", "Festpreis"] as const;
export type BillingType = (typeof BILLING_TYPES)[number];

/** Abrechnungsart aus dem eigenen Feld 1 des Projekts. Fehlt sie oder ist der Wert unbekannt, undefined. */
export function billingType(project: Ninja | undefined): BillingType | undefined {
  return BILLING_TYPES.find((t) => t === project?.custom_value1);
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

const DAY = 86_400;

/** Beginn eines Tages in der Zeitzone, auch an Tagen mit Zeitumstellung. */
export function dayStart(day: string, zone: string): number {
  const utc = Date.parse(`${day}T00:00:00Z`) / 1000;
  if (Number.isNaN(utc) || new Date(utc * 1000).toISOString().slice(0, 10) !== day) throw new Error(`Ungültiges Datum: ${day}`);
  // Der frühere Zeitpunkt, der schon auf dem Tag liegt, ist sein Beginn.
  const starts = instantsNear(utc, zone).filter((t) => toLocal(t, zone).startsWith(day));
  return Math.min(...starts);
}

/**
 * Mögliche Zeitpunkte einer Ortszeit, die als utc gelesen wurde. Um eine Umstellung herum gilt der Versatz vom Vortag oder vom Folgetag.
 * Ob ein Zeitpunkt wirklich diese Ortszeit ergibt, prüft der Aufrufer.
 */
export function instantsNear(utc: number, zone: string): number[] {
  return [...new Set([utc - DAY, utc + DAY].map((near) => utc - offsetAt(near, zone)))];
}

function offsetAt(ts: number, zone: string): number {
  return Date.parse(`${toLocal(ts, zone).slice(0, 19)}Z`) / 1000 - ts;
}

/** Beginn des Folgetags, damit ein Zeitraum seinen letzten Tag ganz enthält. */
export function dayEnd(day: string, zone: string): number {
  dayStart(day, zone); // prüft das Datum
  return dayStart(new Date(Date.parse(`${day}T00:00:00Z`) + DAY * 1000).toISOString().slice(0, 10), zone);
}

/** Sekunden des Eintrags im Zeitraum [from, to). */
export function clip(entry: Entry, from: number, to: number, now: number): number {
  return Math.max(0, Math.min(entry.end ?? now, to) - Math.max(entry.start, from));
}

/** Satz der Aufgabe, sonst des Projekts. 0 heißt „kein eigener Satz“, dann gilt der Standardsatz, den der Server nicht kennt. */
export function rateOf(task: Ninja): number | undefined {
  return [task.rate, (task.project as Ninja | undefined)?.task_rate].map(Number).find((r) => r > 0);
}

export interface Sum {
  seconds: number;
  /** nur aus Sekunden mit bekanntem Satz */
  amount: number;
  /** Sekunden ohne bekannten Satz, in seconds enthalten */
  unrated: number;
}

export interface Totals {
  /** abrechenbar, je Stand. festpreis = ohne gültige Rechnung in einem Festpreisprojekt, zählt nicht als offen */
  billable: Record<Stand | "festpreis", Sum>;
  nonBillable: number;
}

export interface ProjectTotals extends Totals {
  project: Ninja;
  /** abrechenbar seit Projektbeginn, unabhängig vom Zeitraum */
  sinceStart: Sum;
  running: Array<{ task: Ninja; since: number }>;
}

export interface Summary {
  projects: ProjectTotals[];
  total: Totals;
  /** Einträge, die über den Rand des Zeitraums reichen */
  cut: number;
  noProject: { tasks: number; seconds: number };
  unknown: { tasks: number; seconds: number };
  /** offen trotz verknüpfter Rechnung, weil sie storniert, rückgängig gemacht oder gelöscht ist */
  released: { tasks: number; seconds: number };
  unreadable: Ninja[];
}

const emptySum = (): Sum => ({ seconds: 0, amount: 0, unrated: 0 });
const emptyTotals = (): Totals => ({
  billable: { offen: emptySum(), "im Entwurf": emptySum(), abgerechnet: emptySum(), unbekannt: emptySum(), festpreis: emptySum() },
  nonBillable: 0,
});

function add(sum: Sum, sec: number, rate: number | undefined) {
  sum.seconds += sec;
  if (rate === undefined) sum.unrated += sec;
  else sum.amount += (sec / 3600) * rate;
}

/** Stunden und Beträge je Projekt im Zeitraum [from, to). Rundet nicht. */
export function summarize(tasks: Ninja[], { from, to, now }: { from: number; to: number; now: number }): Summary {
  const projects = new Map<string, ProjectTotals>();
  const out: Summary = { projects: [], total: emptyTotals(), cut: 0, noProject: { tasks: 0, seconds: 0 }, unknown: { tasks: 0, seconds: 0 }, released: { tasks: 0, seconds: 0 }, unreadable: [] };

  for (const task of tasks) {
    let entries: Entry[];
    try {
      entries = parseLog(task.time_log);
    } catch {
      out.unreadable.push(task);
      continue;
    }
    const inPeriod = entries.map((entry) => ({ entry, sec: clip(entry, from, to, now) })).filter((x) => x.sec > 0);
    out.cut += inPeriod.filter((x) => x.sec < seconds(x.entry, now)).length;

    if (!task.project_id) {
      if (inPeriod.length === 0) continue;
      out.noProject.tasks++;
      out.noProject.seconds += inPeriod.reduce((a, x) => a + x.sec, 0);
      continue;
    }
    const key = String(task.project_id);
    const p = projects.get(key) ?? { ...emptyTotals(), project: { client: task.client, ...(task.project as Ninja | undefined), id: key }, sinceStart: emptySum(), running: [] };
    projects.set(key, p);

    const rate = rateOf(task);
    for (const e of entries) if (e.billable) add(p.sinceStart, seconds(e, now), rate);

    const { stand } = standOf(task);
    const bucket = stand === "offen" && billingType(task.project as Ninja | undefined) === "Festpreis" ? "festpreis" : stand;
    let billable = 0;
    for (const { entry, sec } of inPeriod) {
      if (entry.end === null) p.running.push({ task, since: entry.start });
      for (const t of [p, out.total]) {
        if (entry.billable) add(t.billable[bucket], sec, rate);
        else t.nonBillable += sec;
      }
      if (entry.billable) billable += sec;
    }
    const special = bucket === "unbekannt" ? out.unknown : bucket === "offen" && task.invoice_id ? out.released : undefined;
    if (special && billable > 0) {
      special.tasks++;
      special.seconds += billable;
    }
  }
  out.projects = [...projects.values()].filter((p) => p.nonBillable > 0 || Object.values(p.billable).some((x) => x.seconds > 0));
  return out;
}
