// Lesende Werkzeuge für Aufgaben und ihre Zeiten.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ListResponse, NinjaClient } from "../ninja.js";
import { dayEnd, dayStart, parseLog, seconds, standOf, summarize, toLocal, type Entry, type ProjectTotals, type Sum, type TaskLog, type Totals } from "../timelog.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";
import { date, id, page, paging, READ } from "./read.js";

/** Alles, was standOf und rateOf brauchen, dazu Kunde und Status */
export const INCLUDE = "client,project,status,invoice";
const hours = (sec: number) => f.round2(sec / 3600);
export const names = (ts: Ninja[]) => ts.map((t) => `${t.number || "ohne Nummer"} (${t.id})`).join(", ");
export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Alle aktiven Aufgaben mit ihren Zeiten. Unlesbare stehen getrennt, bei mehr als 5000 ist truncated gesetzt. */
export async function loadActiveTasks(ninja: NinjaClient, query: Record<string, string | undefined> = {}) {
  // Über mehrere Seiten braucht es eine eindeutige Reihenfolge. Das Datum ist keine.
  const { items, truncated } = await ninja.getAll<Ninja>("/tasks", { ...query, status: "active", sort: "id|desc" });
  const tasks: TaskLog[] = [];
  const unreadable: Ninja[] = [];
  for (const task of items) {
    try {
      tasks.push({ task, entries: parseLog(task.time_log) });
    } catch {
      unreadable.push(task);
    }
  }
  return { tasks, unreadable, truncated };
}

/** Stunden einer Aufgabe, bei unlesbaren Zeiten der Fehler statt der Stunden. */
function times(t: Ninja, zone: string, now: number) {
  let entries: Entry[];
  try {
    entries = parseLog(t.time_log);
  } catch (e) {
    return { entries: [], fields: { zeiten_fehler: (e as Error).message } };
  }
  const sum = (billable: boolean) => hours(entries.filter((e) => e.billable === billable).reduce((a, e) => a + seconds(e, now), 0));
  const running = entries.find((e) => e.end === null);
  return {
    entries,
    fields: {
      stunden_abrechenbar: sum(true),
      stunden_nicht_abrechenbar: sum(false),
      laeuft_seit: running && toLocal(running.start, zone),
    },
  };
}

function summary(t: Ninja, zone: string, now: number) {
  const { stand, hinweis } = standOf(t);
  return {
    id: t.id,
    nummer: t.number || undefined,
    beschreibung: t.description || undefined,
    kunde: f.clientName(t) || undefined,
    kunde_id: t.client_id || undefined,
    projekt: (t.project as Ninja | undefined)?.name,
    projekt_id: t.project_id || undefined,
    status: (t.status as Ninja | undefined)?.name,
    stand,
    stand_hinweis: hinweis,
    rechnung_id: t.invoice_id || undefined,
    ...times(t, zone, now).fields,
  };
}

export function entryDetail(e: Entry, zone: string, now: number) {
  return {
    beginn: toLocal(e.start, zone),
    ende: e.end === null ? "läuft" : toLocal(e.end, zone),
    stunden: hours(seconds(e, now)),
    text: e.text || undefined,
    abrechenbar: e.billable,
  };
}

/** Aufgabe mit jedem Zeiteintrag. Unlesbare Zeiten stehen als Fehler darin und werfen nicht. */
export function taskDetail(t: Ninja, zone: string, now: number) {
  return {
    ...summary(t, zone, now),
    archiviert: Boolean(t.archived_at) || undefined,
    geloescht: Boolean(t.is_deleted) || undefined,
    eintraege: times(t, zone, now).entries.map((e) => entryDetail(e, zone, now)),
  };
}

// Grenzen für stunden_auswerten. LAST_DAY ist auch in read.ts das offene Ende eines Zeitraums.
const FIRST_DAY = "1970-01-01";
const LAST_DAY = "2999-12-31";
const NO_RATE = "Standardsatz, nicht berechnet";

function sum(s: Sum) {
  if (s.seconds > 0 && s.unrated === s.seconds) return { stunden: hours(s.seconds), betrag: NO_RATE };
  // Nur teils mit Satz: Der Betrag ist zu niedrig, deshalb die fehlenden Stunden dazu nennen.
  return { stunden: hours(s.seconds), betrag: f.round2(s.amount), davon_ohne_satz: s.unrated ? hours(s.unrated) : undefined };
}

function totals(t: Totals) {
  const billable = Object.values(t.billable);
  const unrated = billable.reduce((a, x) => a + x.unrated, 0);
  return {
    offen: sum(t.billable.offen),
    im_entwurf: sum(t.billable["im Entwurf"]),
    abgerechnet: sum(t.billable.abgerechnet),
    festpreis: t.billable.festpreis.seconds ? sum(t.billable.festpreis) : undefined,
    stand_unbekannt: t.billable.unbekannt.seconds ? sum(t.billable.unbekannt) : undefined,
    nicht_abrechenbar: hours(t.nonBillable),
    gesamt: hours(billable.reduce((a, x) => a + x.seconds, t.nonBillable)),
    stunden_ohne_satz: unrated ? { stunden: hours(unrated), betrag: NO_RATE } : undefined,
  };
}

/** Verbrauch seit Projektbeginn gegen das Budget. Ein Budget von 0 heißt „keines“. */
function quota({ project, sinceStart: s }: ProjectTotals) {
  const budgetHours = Number(project.budgeted_hours ?? 0);
  const budgetAmount = Number(project.budgeted_amount ?? 0);
  if (!(budgetHours > 0) && !(budgetAmount > 0)) return undefined;
  return {
    stunden: budgetHours > 0 ? { verbraucht: hours(s.seconds), budget: budgetHours, rest: f.round2(budgetHours - s.seconds / 3600) } : undefined,
    betrag:
      budgetAmount > 0
        ? {
            verbraucht: f.round2(s.amount),
            budget: budgetAmount,
            rest: f.round2(budgetAmount - s.amount),
            hinweis: s.unrated ? `Unvollständig: ${hours(s.unrated)} Stunden ohne eigenen Satz fehlen im Betrag.` : undefined,
          }
        : undefined,
  };
}

/** Stand im Werkzeug → client_status in Invoice Ninja. laeuft filtert der Server selbst, is_running ist nicht verlässlich. */
const CLIENT_STATUS = { offen: "uninvoiced", mit_rechnung: "invoiced", laeuft: undefined, alle: "all" } as const;

/** IDs zu einem Statusnamen, durch Komma getrennt, weil Namen doppelt vorkommen können. Leer, wenn es ihn nicht gibt. */
async function statusIds(ninja: NinjaClient, name: string): Promise<{ ids: string; vorhanden: string }> {
  const { items } = await ninja.getAll<Ninja>("/task_statuses", { status: "active" }, 1000);
  const key = (v: unknown) => String(v).trim().toLowerCase();
  const hits = items.filter((x) => key(x.name) === key(name));
  return { ids: hits.map((x) => x.id).join(","), vorhanden: items.map((x) => x.name).join(", ") };
}

export function registerTimeTools(server: McpServer, ninja: NinjaClient, zone: string) {
  server.registerTool(
    "aufgaben_auflisten",
    {
      title: "Aufgaben auflisten",
      description:
        "Listet aktive Aufgaben mit Projekt, Status, Stunden und Abrechnungsstand, neueste zuerst. Stand 'offen' = ohne Rechnung, 'mit_rechnung' = auch Entwürfe und stornierte Rechnungen, 'laeuft' = Timer läuft.",
      inputSchema: {
        projekt_id: id.optional(),
        kunde_id: id.optional(),
        stand: z.enum(["offen", "mit_rechnung", "laeuft", "alle"]).default("offen"),
        status: z.string().trim().min(1).max(100).optional().describe("Name des Aufgabenstatus. Findet nur Aufgaben ohne Rechnung"),
        suche: z.string().max(100).optional().describe("Suchbegriff in Beschreibung, Nummer, Zeittexten, Projekt und Kunde"),
        ...page,
      },
      annotations: READ,
    },
    async ({ projekt_id, kunde_id, stand, status, suche, seite, pro_seite }) => {
      if (status && stand === "mit_rechnung") {
        return f.errorResult("Invoice Ninja filtert nach Aufgabenstatus nur Aufgaben ohne Rechnung. Status und Stand 'mit_rechnung' gehen nicht zusammen.");
      }
      const found = status ? await statusIds(ninja, status) : undefined;
      // Kein throw: Die Meldung enthält die Eingabe, und der Text einer Ausnahme landet im Log.
      if (found && !found.ids) return f.errorResult(`Aufgabenstatus „${status}“ gibt es nicht. Vorhanden: ${found.vorhanden}`);
      const query = {
        project_tasks: projekt_id,
        client_id: kunde_id,
        client_status: CLIENT_STATUS[stand],
        task_status: found?.ids,
        filter: suche,
        status: "active",
        include: INCLUDE,
        sort: "date|desc",
      };
      const now = nowSeconds();
      const hinweise = status && stand !== "offen" ? ["Mit Aufgabenstatus erscheinen nur Aufgaben ohne Rechnung."] : [];
      if (stand !== "laeuft") {
        const r = await ninja.get<ListResponse<Ninja>>("/tasks", { ...query, page: seite, per_page: pro_seite });
        return f.result({
          aufgaben: r.data.map((t) => summary(t, zone, now)),
          seiten: paging(r),
          zeitzone: zone,
          hinweise: hinweise.length ? hinweise : undefined,
        });
      }

      const { tasks, unreadable, truncated } = await loadActiveTasks(ninja, query);
      const hits = tasks
        .filter((x) => x.entries.some((e) => e.end === null))
        .map(({ task, entries }) => ({ task, start: entries[0]!.start }))
        .sort((a, b) => b.start - a.start);
      if (unreadable.length) hinweise.push(`Zeiten unlesbar, Timer nicht geprüft: ${names(unreadable)}`);
      if (truncated) hinweise.push("Mehr als 5000 Aufgaben, Liste unvollständig");
      return f.result({
        aufgaben: hits.slice((seite - 1) * pro_seite, seite * pro_seite).map((x) => summary(x.task, zone, now)),
        seiten: { gesamt: hits.length, seite, seiten: Math.max(1, Math.ceil(hits.length / pro_seite)) },
        zeitzone: zone,
        hinweise: hinweise.length ? hinweise : undefined,
      });
    },
  );

  server.registerTool(
    "aufgabe_anzeigen",
    {
      title: "Aufgabe anzeigen",
      description: "Zeigt eine Aufgabe mit Abrechnungsstand und jedem Zeiteintrag. Ein laufender Timer zählt bis jetzt.",
      inputSchema: { aufgabe_id: id },
      annotations: READ,
    },
    async ({ aufgabe_id }) => {
      const t = (await ninja.get<{ data: Ninja }>(`/tasks/${aufgabe_id}`, { include: INCLUDE })).data;
      return f.result({ aufgabe: taskDetail(t, zone, nowSeconds()), zeitzone: zone });
    },
  );

  server.registerTool(
    "stunden_auswerten",
    {
      title: "Stunden auswerten",
      description:
        "Stunden und Beträge je Projekt in einem Zeitraum: offen, im Entwurf, abgerechnet und nicht abrechenbar, Stunden aus Festpreisprojekten getrennt unter 'festpreis', dazu das Kontingent seit Projektbeginn. Einträge über den Rand zählen anteilig, laufende Timer bis jetzt, archivierte Aufgaben zählen mit.",
      inputSchema: { von: date, bis: date.describe("letzter Tag, zählt ganz mit"), projekt_id: id.optional(), kunde_id: id.optional() },
      annotations: READ,
    },
    async ({ von, bis, projekt_id, kunde_id }) => {
      if (bis < von) return f.errorResult("'bis' liegt vor 'von'.");
      if (von < FIRST_DAY || bis > LAST_DAY) return f.errorResult(`Der Zeitraum muss zwischen ${FIRST_DAY} und ${LAST_DAY} liegen.`);
      const from = dayStart(von, zone);
      const to = dayEnd(bis, zone);
      // Der Zeitraumfilter von Invoice Ninja sieht nur den ersten Eintrag einer Aufgabe. Deshalb alle laden und selbst schneiden.
      const { items, truncated } = await ninja.getAll<Ninja>("/tasks", {
        project_tasks: projekt_id,
        client_id: kunde_id,
        status: "active,archived",
        include: INCLUDE,
        sort: "id|asc",
      });
      const s = summarize(items, { from, to, now: nowSeconds() });
      const hinweise = [
        s.cut && `${s.cut} Einträge reichen über den Rand des Zeitraums und zählen anteilig.`,
        s.noProject.tasks && `${s.noProject.tasks} Aufgaben ohne Projekt mit ${hours(s.noProject.seconds)} Stunden sind nicht in den Summen. Bitte einem Projekt zuordnen.`,
        s.unreadable.length && `Zeiten unlesbar, nicht in den Summen: ${names(s.unreadable)}`,
        s.unknown.tasks && `${s.unknown.tasks} Aufgaben mit ${hours(s.unknown.seconds)} Stunden haben eine Rechnung, die der Server nicht sehen darf. Sie stehen unter 'stand_unbekannt' und zählen in 'gesamt' und im Kontingent mit.`,
        s.released.tasks &&
          `${s.released.tasks} Aufgaben mit ${hours(s.released.seconds)} Stunden zählen als offen, weil ihre Rechnung storniert, rückgängig gemacht oder gelöscht ist. 'aufgaben_auflisten' zeigt sie unter 'mit_rechnung', nicht unter 'offen'.`,
        truncated && "Mehr als 5000 Aufgaben, Summen unvollständig",
      ].filter(Boolean);
      return f.result({
        zeitraum: { von, bis },
        zeitzone: zone,
        projekte: s.projects
          .map((p) => ({
            projekt: p.project.name,
            projekt_id: p.project.id,
            kunde: f.clientName(p.project) || undefined,
            ...totals(p),
            kontingent: quota(p),
            laufende_timer: p.running.length
              ? p.running.map(({ task, since }) => ({ aufgabe_id: task.id, nummer: task.number || undefined, laeuft_seit: toLocal(since, zone) }))
              : undefined,
          }))
          .sort((a, b) => [a.kunde, a.projekt].join(" ").localeCompare([b.kunde, b.projekt].join(" "), "de")),
        gesamt: totals(s.total),
        beträge: "Stunden mal Satz von Aufgabe oder Projekt, nicht aus der Rechnung. Eine von Hand geänderte Rechnung kann abweichen. Ohne Umrechnung fremder Währungen",
        hinweise: hinweise.length ? hinweise : undefined,
      });
    },
  );
}
