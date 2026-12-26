// Lesende Werkzeuge für Aufgaben und ihre Zeiten.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NinjaClient } from "../ninja.js";
import { parseLog, seconds, standOf, toLocal, type Entry } from "../timelog.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";
import { id, READ } from "./read.js";

const INCLUDE = "client,project,status,invoice";
const hours = (sec: number) => f.round2(sec / 3600);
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

export function registerTimeTools(server: McpServer, ninja: NinjaClient, zone: string) {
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
