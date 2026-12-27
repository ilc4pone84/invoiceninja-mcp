// Wählt aus, welche Aufgaben eines Projekts auf eine Rechnung können, ohne Netzzugriff. Alle Zeiten sind Unix-Sekunden.
import { clip, dayEnd, parseLog, rateOf, seconds, standOf, toLocal, type Entry } from "./timelog.js";
import type { Ninja } from "./tools/format.js";

/** Aufgabe, die auf die Rechnung kann. Abgerechnet wird immer die ganze Aufgabe. */
export interface Billable {
  task: Ninja;
  text: string;
  /** abrechenbar, je Aufgabe kaufmännisch auf zwei Stellen gerundet wie Task::getQuantity */
  hours: number;
  rate: number;
  /** nur zur Anzeige, den Betrag der Rechnung rechnet Invoice Ninja */
  amount: number;
  nonBillableSeconds: number;
  /** Beginn des ersten und Ende des letzten abrechenbaren Eintrags */
  first: number;
  last: number;
}

export interface Skipped {
  task: Ninja;
  reason: string;
}

export interface Selection {
  billable: Billable[];
  /** Die verknüpfte Rechnung ist storniert, rückgängig gemacht oder gelöscht. Nur auf ausdrücklichen Wunsch neu abrechnen. */
  released: Billable[];
  /** hängt an einer gültigen Rechnung oder einem Entwurf */
  billed: Skipped[];
  skipped: Skipped[];
}

export interface SelectOptions {
  /** letzter Tag, zählt ganz mit */
  bis?: string;
  zone: string;
}

const hoursOf = (sec: number) => Math.round(sec / 36) / 100;
/** Stunden zur Anzeige, z. B. 3,50. */
export const formatHours = (hours: number) => hours.toFixed(2).replace(".", ",");
const total = (entries: Entry[]) => entries.reduce((a, e) => a + seconds(e, 0), 0);

/** Kaufmännisch auf Cent. toFixed gleicht Werte wie 1357,4999999 aus, die eigentlich genau auf der Hälfte liegen. */
export const cents = (amount: number) => Math.round(Number((amount * 100).toFixed(4))) / 100;

/** Prüft eine Aufgabe ohne ihren Abrechnungsstand. Ein string ist der Grund, warum sie nicht auf die Rechnung kann. */
function check(task: Ninja, { bis, zone }: SelectOptions): Billable | string {
  let entries: Entry[];
  try {
    entries = parseLog(task.time_log);
  } catch {
    return "Die Zeiten sind unlesbar.";
  }
  if (entries.some((e) => e.end === null)) return "Der Timer läuft noch.";
  if (bis !== undefined) {
    const end = dayEnd(bis, zone);
    const after = entries.reduce((a, e) => a + clip(e, end, Infinity, 0), 0);
    if (after > 0) return `Hat Zeiten nach dem ${bis}: ${formatHours(hoursOf(total(entries) - after))} h davor, ${formatHours(hoursOf(after))} h danach.`;
  }
  const billable = entries.filter((e) => e.billable && seconds(e, 0) > 0);
  const hours = hoursOf(total(billable));
  if (hours === 0) return "Hat keine abrechenbare Zeit.";
  const text = String(task.description ?? "").trim();
  if (!text) return "Hat keine Beschreibung, sie steht als Leistung auf der Rechnung.";
  const rate = rateOf(task);
  if (rate === undefined) return "Weder Aufgabe noch Projekt haben einen Stundensatz.";
  return {
    task,
    text,
    hours,
    rate,
    amount: cents(hours * rate),
    nonBillableSeconds: total(entries.filter((e) => !e.billable)),
    first: Math.min(...billable.map((e) => e.start)),
    last: Math.max(...billable.map((e) => e.end!)),
  };
}

/** Teilt die Aufgaben eines Projekts auf. Braucht include=project,invoice. */
export function selectBillable(tasks: Ninja[], opts: SelectOptions): Selection {
  const out: Selection = { billable: [], released: [], billed: [], skipped: [] };
  for (const task of tasks) {
    const { stand, hinweis } = standOf(task);
    if (stand === "unbekannt") out.skipped.push({ task, reason: `Hängt an einer Rechnung. ${hinweis}` });
    else if (stand !== "offen") out.billed.push({ task, reason: stand === "im Entwurf" ? "Steht schon in einem Rechnungsentwurf." : "Ist schon abgerechnet." });
    else {
      const checked = check(task, opts);
      if (typeof checked === "string") out.skipped.push({ task, reason: checked });
      else (task.invoice_id ? out.released : out.billable).push(checked);
    }
  }
  return out;
}

/** Vom ersten bis zum letzten abgerechneten Tag, z. B. 10.–21.11.2026. */
export function servicePeriod(items: Billable[], zone: string): string {
  const day = (t: number) => toLocal(t, zone).slice(0, 10).split("-").reverse() as [string, string, string];
  const [d1, m1, y1] = day(Math.min(...items.map((x) => x.first)));
  // Ein Ende um Mitternacht gehört noch zum Vortag.
  const [d2, m2, y2] = day(Math.max(...items.map((x) => x.last)) - 1);
  const end = `${d2}.${m2}.${y2}`;
  if (y1 !== y2) return `${d1}.${m1}.${y1}–${end}`;
  if (m1 !== m2) return `${d1}.${m1}.–${end}`;
  return d1 === d2 ? end : `${d1}.–${end}`;
}

/** Summen ausgewählter Aufgaben. */
export function sumOf(items: Billable[]) {
  return { hours: cents(items.reduce((a, x) => a + x.hours, 0)), amount: cents(items.reduce((a, x) => a + x.amount, 0)) };
}
