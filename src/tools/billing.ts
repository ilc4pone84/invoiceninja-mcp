// Werkzeuge zum Abrechnen erfasster Zeiten nach Aufwand.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { selectBillable, servicePeriod, sumOf, type Billable, type SelectOptions, type Skipped } from "../billing.js";
import type { NinjaClient } from "../ninja.js";
import type { Notifier } from "../notify.js";
import { billingType, dayStart } from "../timelog.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";
import { date, id, READ } from "./read.js";
import { inTurnAll, writeOnce } from "./safewrite.js";
import { INCLUDE } from "./times.js";
import { documentBody, documentFields, fmt, leistungszeitraum, WRITE } from "./write.js";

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

/** Die gewünschten Aufgaben oder je ungeeigneter Aufgabe der Grund. */
function pick(tasks: Ninja[], ids: string[], opts: SelectOptions): { items: Billable[] } | { refusal: string } {
  const s = selectBillable(tasks, opts);
  const usable = new Map([...s.billable, ...s.released].map((x) => [x.task.id, x]));
  const reasons = new Map([...s.billed, ...s.skipped].map((x) => [x.task.id, x.reason]));
  const bad = ids.filter((i) => !usable.has(i)).map((i) => `Aufgabe ${i}: ${reasons.get(i) ?? "Gehört nicht zu diesem Projekt oder ist gelöscht."}`);
  if (bad.length) return { refusal: `Es wurde nichts angelegt.\n${bad.join("\n")}\nMit abrechnung_vorschau den aktuellen Stand ansehen.` };
  return { items: ids.map((i) => usable.get(i)!) };
}

/** Prüft nach dem Anlegen, ob jede Aufgabe am Entwurf hängt. Der Entwurf besteht schon, deshalb wirft es nie. */
async function linkWarning(ninja: NinjaClient, projectId: string, invoiceId: unknown, ids: string[]): Promise<string | undefined> {
  try {
    const { items } = await loadTasks(ninja, projectId);
    const linked = new Set(items.filter((t) => t.invoice_id === invoiceId).map((t) => t.id));
    const missing = ids.filter((i) => !linked.has(i));
    return missing.length ? `Nicht mit dem Entwurf verknüpft: Aufgabe ${missing.join(", ")}. Ihre Zeit gilt weiter als offen und könnte doppelt abgerechnet werden.` : undefined;
  } catch (e) {
    return `Ob die Aufgaben am Entwurf hängen, ließ sich nicht prüfen (${(e as Error).message}).`;
  }
}

export function registerBillingTools(server: McpServer, ninja: NinjaClient, notify: Notifier, marker: string, zone: string) {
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

  const { positionen: _, ...invoiceFields } = documentFields;
  server.registerTool(
    "rechnung_aus_zeiten_anlegen",
    {
      title: "Rechnungsentwurf aus Zeiten anlegen",
      description:
        "Legt für ein Projekt nach Aufwand einen Rechnungsentwurf an, eine Position je Aufgabe, und verknüpft die Aufgaben damit. Sie gelten danach nicht mehr als offen. Vorher abrechnung_vorschau zeigen und die Aufgaben mit dem Nutzer abstimmen. " +
        "Prüft alles neu und legt nichts an, wenn eine Aufgabe nicht passt. Aufgaben aus 'neu_abrechenbar' nur nennen, wenn der Nutzer das ausdrücklich will. Der Entwurf wird nicht versendet, verwerfen kann ihn nur Jonas in der Weboberfläche.",
      inputSchema: {
        projekt_id: id,
        aufgabe_ids: z.array(id).min(1).max(500).describe("aus abrechnung_vorschau"),
        bis: bis.describe("derselbe Stichtag wie in der Vorschau"),
        ...invoiceFields,
        leistungszeitraum: leistungszeitraum.describe("Ohne Angabe vom ersten bis zum letzten abgerechneten Tag"),
      },
      annotations: WRITE,
    },
    async ({ projekt_id, aufgabe_ids, bis, ...a }) => {
      if (bis) dayStart(bis, zone); // prüft das Datum vor dem ersten Aufruf
      const ids = [...new Set(aufgabe_ids)];
      // Dieselben Schlüssel wie beim Ändern von Zeiten: Zwischen Prüfung und Anlegen kommt über diesen Server keine Zeit dazu.
      return inTurnAll(ids, async () => {
        const project = await loadProject(ninja, projekt_id);
        if (typeof project === "string") return f.errorResult(project);
        const picked = pick((await loadTasks(ninja, projekt_id)).items, ids, { bis, zone });
        if ("refusal" in picked) return f.errorResult(picked.refusal);
        const { items } = picked;
        const body = {
          client_id: project.client_id,
          project_id: projekt_id,
          ...documentBody(marker, { ...a, leistungszeitraum: a.leistungszeitraum ?? servicePeriod(items, zone) }),
          line_items: items.map((x) => ({ type_id: "2", task_id: x.task.id, notes: x.text, quantity: x.hours, cost: x.rate })),
        };
        const d = await writeOnce(
          async () => (await ninja.post<{ data: Ninja }>("/invoices", body)).data,
          (reason) => `Unklar, ob der Entwurf angelegt wurde (${reason}). Vor einem neuen Versuch mit rechnungen_auflisten (Status entwurf) nachsehen.`,
        );
        const hours = sumOf(items).hours;
        const warnings = [
          String(d.status_id) !== "1" && `Die Rechnung hat Status ${d.status_id} statt Entwurf.`,
          await linkWarning(ninja, projekt_id, d.id, ids),
        ].filter(Boolean);
        await notify(`Rechnungsentwurf aus Zeiten: ID ${d.id}, ${hours.toFixed(2).replace(".", ",")} h, Betrag ${fmt(d.amount)}`);
        if (warnings.length) await notify(`WARNUNG: Rechnungsentwurf ${d.id}: ${warnings.join(" ")} Bitte prüfen.`);
        return f.result({ angelegt: f.invoiceDetail(d), stunden: hours, warnung: warnings.join(" ") || undefined });
      });
    },
  );
}
