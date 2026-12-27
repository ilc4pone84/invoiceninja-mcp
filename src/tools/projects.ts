// Werkzeuge für Projekte: auflisten, anzeigen, anlegen und ändern. Nie löschen oder archivieren.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { NinjaClient } from "../ninja.js";
import type { Notifier } from "../notify.js";
import { BILLING_TYPES, billingType } from "../timelog.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";
import { READ } from "./read.js";
import { marked, UPDATE, WRITE } from "./write.js";

const id = z.string().regex(/^[A-Za-z0-9]{1,32}$/, "ID aus Invoice Ninja");

const NO_RATE = "kein eigener Satz, es gilt der Standardsatz von Kunde oder Firma";
const RATE_CHANGED = "Der neue Stundensatz gilt für neue Aufgaben und für vorhandene ohne eigenen Satz. Aufgaben mit eigenem Satz behalten ihn.";

const NO_TYPE = "nicht gesetzt, ohne sie lässt sich das Projekt nicht abrechnen";

const fields = {
  abrechnungsart: z.enum(BILLING_TYPES).optional().describe("Time & Material = nach Aufwand aus den Zeiten, Festpreis = vereinbarter Betrag. Im Zweifel den Nutzer fragen"),
  stundensatz: z.number().min(0).max(10_000).optional().describe("Netto oder brutto wie in den Firmeneinstellungen. 0 = Standardsatz von Kunde oder Firma"),
  budget_stunden: z.number().min(0).max(100_000).optional().describe("Budget in Stunden, 0 = kein Budget"),
  budget_betrag: z.number().min(0).max(10_000_000).optional().describe("Budget als Betrag, 0 = kein Budget"),
  faellig: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Datum als JJJJ-MM-TT").optional(),
  oeffentliche_notiz: z.string().max(5000).optional(),
  private_notiz: z.string().max(5000).optional().describe("nur intern"),
};
const name = z.string().trim().min(1).max(200);

type Fields = { [K in keyof typeof fields]?: z.infer<(typeof fields)[K]> } & { name?: string };

/** Nur angegebene Felder, damit Invoice Ninja die übrigen unverändert lässt. */
function projectBody(a: Fields): Record<string, unknown> {
  const all = {
    name: a.name,
    custom_value1: a.abrechnungsart,
    task_rate: a.stundensatz,
    budgeted_hours: a.budget_stunden,
    budgeted_amount: a.budget_betrag,
    due_date: a.faellig,
    public_notes: a.oeffentliche_notiz,
    private_notes: a.private_notiz,
  };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
}

function summary(p: Ninja) {
  const rate = Number(p.task_rate ?? 0);
  return {
    id: String(p.id),
    nummer: p.number || undefined,
    name: p.name,
    kunde: f.clientName(p) || undefined,
    kunde_id: p.client_id,
    abrechnungsart: billingType(p) ?? (p.custom_value1 ? `unbekannter Wert „${p.custom_value1}“` : NO_TYPE),
    stundensatz: rate > 0 ? rate : NO_RATE,
    budget_stunden: Number(p.budgeted_hours ?? 0) || undefined,
    budget_betrag: Number(p.budgeted_amount ?? 0) || undefined,
    faellig: p.due_date || undefined,
  };
}

function detail(p: Ninja) {
  return {
    ...summary(p),
    oeffentliche_notiz: p.public_notes || undefined,
    private_notiz: p.private_notes || undefined,
    archiviert: Boolean(p.archived_at) || undefined,
    geloescht: Boolean(p.is_deleted) || undefined,
  };
}

export function registerProjectTools(server: McpServer, ninja: NinjaClient, notify: Notifier, marker: string) {
  server.registerTool(
    "projekte_auflisten",
    {
      title: "Projekte auflisten",
      description: "Listet aktive Projekte mit Abrechnungsart, Stundensatz, Budget und Fälligkeit, wahlweise nach Suchbegriff oder Kunde.",
      inputSchema: {
        suche: z.string().max(100).optional().describe("Suchbegriff in Projektname, Kundenname und Notizen"),
        kunde_id: id.optional(),
        seite: z.number().int().min(1).default(1).describe("Seite, beginnt bei 1"),
        pro_seite: z.number().int().min(1).max(100).default(25).describe("Einträge je Seite"),
      },
      annotations: READ,
    },
    async ({ suche, kunde_id, seite, pro_seite }) => {
      // Invoice Ninja filtert Projekte nicht nach Kunde und ignoriert client_id still.
      // Deshalb alle aktiven Projekte laden und hier filtern und blättern.
      const { items, truncated } = await ninja.getAll<Ninja>("/projects", {
        filter: suche,
        status: "active",
        sort: "name|asc",
        include: "client",
      });
      const hits = kunde_id ? items.filter((p) => p.client_id === kunde_id) : items;
      return f.result({
        projekte: hits.slice((seite - 1) * pro_seite, seite * pro_seite).map(summary),
        seiten: { gesamt: hits.length, seite, seiten: Math.max(1, Math.ceil(hits.length / pro_seite)) },
        hinweis: truncated ? "Mehr als 5000 Projekte, Liste unvollständig" : undefined,
      });
    },
  );

  server.registerTool(
    "projekt_anzeigen",
    {
      title: "Projekt anzeigen",
      description: "Zeigt ein Projekt mit Abrechnungsart, Stundensatz, Budget, Fälligkeit und Notizen.",
      inputSchema: { projekt_id: id },
      annotations: READ,
    },
    async ({ projekt_id }) => {
      const r = await ninja.get<{ data: Ninja }>(`/projects/${projekt_id}`, { include: "client" });
      return f.result({ projekt: detail(r.data) });
    },
  );

  server.registerTool(
    "projekt_anlegen",
    {
      title: "Projekt anlegen",
      description: "Legt ein Projekt für einen vorhandenen Kunden an. Vorher mit projekte_auflisten prüfen, ob es das Projekt schon gibt.",
      inputSchema: { kunde_id: id, name, ...fields },
      annotations: WRITE,
    },
    async ({ kunde_id, ...a }) => {
      const r = await ninja.post<{ data: Ninja }>("/projects", {
        client_id: kunde_id,
        ...projectBody(a),
        private_notes: marked(marker, a.private_notiz),
      });
      await notify(`Projekt angelegt: ID ${r.data.id}`);
      return f.result({ angelegt: detail(r.data) });
    },
  );

  server.registerTool(
    "projekt_aendern",
    {
      title: "Projekt ändern",
      description: "Ändert die angegebenen Felder eines aktiven Projekts, alle anderen bleiben. Der Kunde lässt sich nicht ändern.",
      inputSchema: { projekt_id: id, name: name.optional(), ...fields },
      annotations: UPDATE,
    },
    async ({ projekt_id, ...a }) => {
      const body = projectBody(a);
      if (Object.keys(body).length === 0) return f.errorResult("Keine Änderung angegeben.");
      const cur = (await ninja.get<{ data: Ninja }>(`/projects/${projekt_id}`)).data;
      if (cur.is_deleted || cur.archived_at) {
        return f.errorResult(`Projekt ${projekt_id} ist archiviert oder gelöscht und wird nicht geändert.`);
      }
      // Die Markierung sagt, wer das Projekt angelegt hat. Sie bleibt, kommt beim Ändern aber nie dazu.
      if (a.private_notiz !== undefined && String(cur.private_notes ?? "").includes(marker) && !a.private_notiz.includes(marker)) {
        body.private_notes = marked(marker, a.private_notiz);
      }
      const r = await ninja.put<{ data: Ninja }>(`/projects/${projekt_id}`, body);
      await notify(`Projekt geändert: ID ${projekt_id}`);
      const rateChanged = a.stundensatz !== undefined && a.stundensatz !== Number(cur.task_rate ?? 0);
      return f.result({ geaendert: detail(r.data), hinweis: rateChanged ? RATE_CHANGED : undefined });
    },
  );
}
