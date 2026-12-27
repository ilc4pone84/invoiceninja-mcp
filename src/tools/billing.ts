// Werkzeuge zum Abrechnen erfasster Zeiten nach Aufwand.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { selectBillable, servicePeriod, sumOf, type Billable, type Skipped } from "../billing.js";
import type { NinjaClient } from "../ninja.js";
import { billingType, dayStart } from "../timelog.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";
import { date, id, READ } from "./read.js";
import { INCLUDE } from "./times.js";

const bis = date.optional().describe("Stichtag, letzter Tag, zählt ganz mit. Aufgaben mit späteren Zeiten bleiben offen. Ohne Angabe alles Offene");

/** Das Projekt oder warum es sich nicht nach Zeiten abrechnen lässt. */
async function loadProject(ninja: NinjaClient, projectId: string): Promise<Ninja | string> {
  const project = (await ninja.get<{ data: Ninja }>(`/projects/${projectId}`, { include: "client" })).data;
  if (project.is_deleted) return `Projekt ${projectId} ist gelöscht.`;
  const type = billingType(project);
  if (type === "Festpreis") {
    return `Projekt ${projectId} hat einen Festpreis und wird nicht nach Zeiten abgerechnet. Den vereinbarten Betrag mit rechnung_entwurf_anlegen als freie Position abrechnen, z. B. „Abschlag 1 von 2“, mit leistungszeitraum.`;
  }
  if (!type) return `Projekt ${projectId} hat keine gültige Abrechnungsart. Den Nutzer fragen, ob es nach Aufwand (Time & Material) oder zum Festpreis läuft, und sie mit projekt_aendern setzen.`;
  return project;
}

/** Alle nicht gelöschten Aufgaben des Projekts, auch archivierte. */
function loadTasks(ninja: NinjaClient, projectId: string) {
  return ninja.getAll<Ninja>("/tasks", { project_tasks: projectId, status: "active,archived", include: INCLUDE, sort: "id|asc" });
}

const label = (t: Ninja) => ({ aufgabe_id: t.id, nummer: t.number || undefined });

function item(x: Billable) {
  const projectRate = Number((x.task.project as Ninja | undefined)?.task_rate ?? 0);
  return {
    ...label(x.task),
    text: x.text,
    stunden: x.hours,
    satz: x.rate,
    betrag: x.amount,
    nicht_abrechenbare_stunden: f.round2(x.nonBillableSeconds / 3600) || undefined,
    hinweis: projectRate > 0 && projectRate !== x.rate ? `Eigener Satz der Aufgabe, das Projekt hat ${projectRate}.` : undefined,
  };
}

function group(items: Billable[], zone: string) {
  const { hours, amount } = sumOf(items);
  return { aufgaben: items.map(item), stunden: hours, betrag: amount, leistungszeitraum: items.length ? servicePeriod(items, zone) : undefined };
}

/** Aufgaben nicht mehr gültiger Rechnungen, je Rechnung. */
function byInvoice(items: Billable[], zone: string) {
  const ids = [...new Set(items.map((x) => x.task.invoice_id))];
  return ids.map((invoiceId) => {
    const own = items.filter((x) => x.task.invoice_id === invoiceId);
    const invoice = own[0]!.task.invoice as Ninja;
    const free = ((invoice.line_items as Ninja[] | undefined) ?? []).filter((li) => !li.task_id).length;
    return {
      rechnung_id: invoiceId,
      rechnung_nummer: invoice.number || undefined,
      grund: standText(invoice),
      ...group(own, zone),
      hinweis: free ? `${free} Positionen dieser Rechnung hängen an keiner Aufgabe. Sie kommen nicht mit und müssen im neuen Entwurf ergänzt werden.` : undefined,
    };
  });
}

const standText = (invoice: Ninja) => (invoice.is_deleted ? "gelöscht" : f.INVOICE_STATUS[String(invoice.status_id)]);

const skippedItem = ({ task, reason }: Skipped) => ({ ...label(task), beschreibung: task.description || undefined, grund: reason });

export function registerBillingTools(server: McpServer, ninja: NinjaClient, zone: string) {
  server.registerTool(
    "abrechnung_vorschau",
    {
      title: "Abrechnung vorschauen",
      description:
        "Zeigt, was sich für ein Projekt nach Aufwand (Time & Material) abrechnen lässt: Aufgaben mit Stunden, Satz und Betrag, Summe und Leistungszeitraum, dazu die ausgelassenen Aufgaben mit Grund. Schreibt nichts. " +
        "'neu_abrechenbar' sind Aufgaben stornierter, rückgängig gemachter oder gelöschter Rechnungen. Sie zählen nicht in der Summe und kommen nur auf ausdrücklichen Wunsch des Nutzers auf eine neue Rechnung.",
      inputSchema: { projekt_id: id, bis },
      annotations: READ,
    },
    async ({ projekt_id, bis }) => {
      if (bis) dayStart(bis, zone); // prüft das Datum vor dem ersten Aufruf
      const project = await loadProject(ninja, projekt_id);
      if (typeof project === "string") return f.errorResult(project);
      const { items, truncated } = await loadTasks(ninja, projekt_id);
      const s = selectBillable(items, { bis, zone });
      return f.result({
        projekt: project.name,
        projekt_id,
        kunde: f.clientName(project) || undefined,
        stichtag: bis,
        abrechenbar: group(s.billable, zone),
        neu_abrechenbar: s.released.length ? byInvoice(s.released, zone) : undefined,
        ausgelassen: s.skipped.length ? s.skipped.map(skippedItem) : undefined,
        schon_auf_rechnung_oder_entwurf: s.billed.length || undefined,
        hinweis: truncated ? "Mehr als 5000 Aufgaben, Vorschau unvollständig" : undefined,
        zeitzone: zone,
      });
    },
  );
}
