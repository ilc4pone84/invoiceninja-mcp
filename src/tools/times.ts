// Lesende Werkzeuge für Aufgaben und ihre Zeiten.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ListResponse, NinjaClient } from "../ninja.js";
import { parseLog, seconds, standOf, toLocal, type Entry } from "../timelog.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";
import { id, page, paging, READ } from "./read.js";

const INCLUDE = "client,project,status,invoice";
const hours = (sec: number) => f.round2(sec / 3600);
const names = (ts: Ninja[]) => ts.map((t) => `${t.number || "ohne Nummer"} (${t.id})`).join(", ");
const nowSeconds = () => Math.floor(Date.now() / 1000);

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

/** Stand im Werkzeug → client_status in Invoice Ninja. laeuft filtert der Server selbst, is_running ist nicht verlässlich. */
const CLIENT_STATUS = { offen: "uninvoiced", mit_rechnung: "invoiced", laeuft: undefined, alle: "all" } as const;

/** IDs zu einem Statusnamen, durch Komma getrennt, weil Namen doppelt vorkommen können. */
async function statusIds(ninja: NinjaClient, name: string): Promise<string> {
  const { items } = await ninja.getAll<Ninja>("/task_statuses", { status: "active" }, 1000);
  const key = (v: unknown) => String(v).trim().toLowerCase();
  const hits = items.filter((x) => key(x.name) === key(name));
  if (hits.length === 0) throw new Error(`Aufgabenstatus „${name}“ gibt es nicht. Vorhanden: ${items.map((x) => x.name).join(", ")}`);
  return hits.map((x) => x.id).join(",");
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
      const query = {
        project_tasks: projekt_id,
        client_id: kunde_id,
        client_status: CLIENT_STATUS[stand],
        task_status: status && (await statusIds(ninja, status)),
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

      const { items, truncated } = await ninja.getAll<Ninja>("/tasks", query);
      const unreadable: Ninja[] = [];
      const hits = items.filter((t) => {
        try {
          return parseLog(t.time_log).some((e) => e.end === null);
        } catch {
          unreadable.push(t);
          return false;
        }
      });
      if (unreadable.length) hinweise.push(`Zeiten unlesbar, Timer nicht geprüft: ${names(unreadable)}`);
      if (truncated) hinweise.push("Mehr als 5000 Aufgaben, Liste unvollständig");
      return f.result({
        aufgaben: hits.slice((seite - 1) * pro_seite, seite * pro_seite).map((t) => summary(t, zone, now)),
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
      const now = nowSeconds();
      return f.result({
        aufgabe: {
          ...summary(t, zone, now),
          archiviert: Boolean(t.archived_at) || undefined,
          geloescht: Boolean(t.is_deleted) || undefined,
          eintraege: times(t, zone, now).entries.map((e) => ({
            beginn: toLocal(e.start, zone),
            ende: e.end === null ? "läuft" : toLocal(e.end, zone),
            stunden: hours(seconds(e, now)),
            text: e.text || undefined,
            abrechenbar: e.billable,
          })),
        },
        zeitzone: zone,
      });
    },
  );
}
