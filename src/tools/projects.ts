// Werkzeuge für Projekte: auflisten und anzeigen.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { NinjaClient } from "../ninja.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const id = z.string().regex(/^[A-Za-z0-9]{1,32}$/, "ID aus Invoice Ninja");

const NO_RATE = "kein eigener Satz, es gilt der Standardsatz von Kunde oder Firma";

function summary(p: Ninja) {
  const rate = Number(p.task_rate ?? 0);
  return {
    id: String(p.id),
    nummer: p.number || undefined,
    name: p.name,
    kunde: f.clientName(p) || undefined,
    kunde_id: p.client_id,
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

export function registerProjectTools(server: McpServer, ninja: NinjaClient) {
  server.registerTool(
    "projekte_auflisten",
    {
      title: "Projekte auflisten",
      description: "Listet aktive Projekte mit Stundensatz, Budget und Fälligkeit, wahlweise nach Suchbegriff oder Kunde.",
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
      description: "Zeigt ein Projekt mit Stundensatz, Budget, Fälligkeit und Notizen.",
      inputSchema: { projekt_id: id },
      annotations: READ,
    },
    async ({ projekt_id }) => {
      const r = await ninja.get<{ data: Ninja }>(`/projects/${projekt_id}`, { include: "client" });
      return f.result({ projekt: detail(r.data) });
    },
  );
}
