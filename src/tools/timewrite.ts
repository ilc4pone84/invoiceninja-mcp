// Schreibende Werkzeuge für Zeiten.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NinjaError, type NinjaClient } from "../ninja.js";
import type { Notifier } from "../notify.js";
import { checkEntry, insertEntry, localToUnix, sameLog, serializeLog } from "../timeedit.js";
import { parseLog, seconds, standOf, type Entry } from "../timelog.js";
import * as f from "./format.js";
import type { Ninja } from "./format.js";
import { id } from "./read.js";
import { nowSeconds, taskDetail } from "./times.js";
import { WRITE } from "./write.js";

const fmtHours = (sec: number) => (sec / 3600).toFixed(2).replace(".", ",");

/** Legt eine Aufgabe an. Wiederholt nichts, denn ohne klare Antwort kann sie trotzdem angelegt sein. */
async function createTask(ninja: NinjaClient, body: { project_id: string; description: string; time_log: string }): Promise<Ninja> {
  try {
    return (await ninja.post<{ data: Ninja }>("/tasks", body)).data;
  } catch (e) {
    const status = e instanceof NinjaError ? e.status : undefined;
    if (status !== undefined && status >= 300 && status < 500) throw e; // klar abgelehnt
    throw new NinjaError(
      `Unklar, ob die Aufgabe angelegt wurde (${(e as Error).message}). Vor einem neuen Versuch mit aufgaben_auflisten nachsehen, sonst steht die Zeit doppelt.`,
      status,
    );
  }
}

/** Letzte Änderung je Aufgabe. Auf Modulebene, weil je Anfrage ein neuer MCP-Server entsteht. */
const queue = new Map<string, Promise<void>>();

/** Führt Änderungen derselben Aufgabe nacheinander aus, auch wenn die vorige gescheitert ist. */
function inTurn<T>(taskId: string, run: () => Promise<T>): Promise<T> {
  const result = (queue.get(taskId) ?? Promise.resolve()).then(run);
  const done = result.then(() => {}, () => {}).then(() => {
    if (queue.get(taskId) === done) queue.delete(taskId);
  });
  queue.set(taskId, done);
  return result;
}

/** Warum sich die Zeiten einer Aufgabe nicht ändern lassen. Braucht include=invoice. */
function lockReason(task: Ninja): string | undefined {
  if (task.invoice_id) {
    // Auch bei einer stornierten Rechnung bleibt die Verknüpfung bestehen und die Aufgabe gesperrt.
    const { stand, hinweis } = standOf(task);
    const reason = hinweis ?? (stand === "im Entwurf" ? "Sie steht in einem Rechnungsentwurf." : "Sie ist abgerechnet.");
    return `ist mit einer Rechnung verknüpft. ${reason} Ihre Zeiten lassen sich nur in der Weboberfläche ändern.`;
  }
  return task.is_deleted || task.archived_at ? "ist archiviert oder gelöscht." : undefined;
}

/**
 * Einziger Weg, Zeiten einer vorhandenen Aufgabe zu ändern. Ohne time_log im PUT löscht Invoice Ninja alle Zeiten,
 * ohne number vergibt es eine neue Nummer. Deshalb geht immer beides vollständig mit.
 * Meldungen von Ausnahmen landen im Serverlog, change darf darin keine Texte nennen.
 */
function changeTimes(
  ninja: NinjaClient,
  taskId: string,
  change: (entries: Entry[]) => Entry[],
  { needsProject }: { needsProject: boolean },
): Promise<{ task: Ninja; hinweis?: string }> {
  return inTurn(taskId, async () => {
    const path = `/tasks/${taskId}`;
    const cur = (await ninja.get<{ data: Ninja }>(path, { include: "invoice" })).data;
    const locked = lockReason(cur);
    if (locked) throw new Error(`Aufgabe ${taskId} ${locked}`);
    if (needsProject && !cur.project_id) {
      throw new Error(`Aufgabe ${taskId} gehört zu keinem Projekt. Bitte zuerst in der Weboberfläche zuordnen.`);
    }
    const next = change(parseLog(cur.time_log));
    const task = (await ninja.put<{ data: Ninja }>(path, { number: cur.number, time_log: serializeLog(next) })).data;
    return { task, hinweis: storedAs(task, next) ? undefined : "Invoice Ninja hat andere Zeiten gespeichert als gesendet, zum Beispiel gerundet. Es gelten die Zeiten in diesem Ergebnis." };
  });
}

function storedAs(task: Ninja, sent: Entry[]): boolean {
  try {
    return sameLog(parseLog(task.time_log), sent);
  } catch {
    return false; // schon gespeichert, also kein Fehler. taskDetail nennt die unlesbaren Zeiten.
  }
}

export function registerTimeWriteTools(server: McpServer, ninja: NinjaClient, notify: Notifier, zone: string) {
  const localTime = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "Ortszeit als JJJJ-MM-TTThh:mm, ohne Versatz")
    .describe(`Ortszeit in ${zone} ohne Versatz, z. B. 2026-12-22T09:00`);

  server.registerTool(
    "zeit_nachtragen",
    {
      title: "Zeit nachtragen",
      description:
        "Trägt eine vergangene Zeit nach, entweder in einer vorhandenen Aufgabe (aufgabe_id) oder in einer neuen (projekt_id und beschreibung). Vorher mit aufgaben_auflisten nach einer passenden Aufgabe suchen. " +
        "Eine vorhandene Aufgabe braucht ein Projekt und darf mit keiner Rechnung verknüpft sein, ihre übrigen Zeiten bleiben gleich. Eine neue Aufgabe braucht ein aktives Projekt aus projekte_auflisten.",
      inputSchema: {
        aufgabe_id: id.optional().describe("vorhandene Aufgabe, dann ohne projekt_id und beschreibung"),
        projekt_id: id.optional().describe("Projekt der neuen Aufgabe, nur zusammen mit beschreibung"),
        beschreibung: z.string().trim().min(1).max(2000).optional().describe("Text der neuen Aufgabe"),
        beginn: localTime,
        ende: localTime,
        text: z.string().max(2000).default("").describe("Text des Zeiteintrags"),
        abrechenbar: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    async ({ aufgabe_id, projekt_id, beschreibung, beginn, ende, text, abrechenbar }) => {
      const now = nowSeconds();
      const entry: Entry = { start: localToUnix(beginn, zone), end: localToUnix(ende, zone), text, billable: abrechenbar };
      checkEntry(entry, now);
      const message = (taskId: unknown) => `Zeit nachgetragen: Aufgabe ID ${taskId}, ${fmtHours(seconds(entry, now))} h`;

      if (aufgabe_id && !projekt_id && !beschreibung) {
        const { task, hinweis } = await changeTimes(ninja, aufgabe_id, (entries) => insertEntry(entries, entry), { needsProject: true });
        await notify(message(aufgabe_id));
        return f.result({ geaendert: taskDetail(task, zone, now), hinweis, zeitzone: zone });
      }
      if (aufgabe_id || !projekt_id || !beschreibung) {
        return f.errorResult("Bitte entweder aufgabe_id angeben oder projekt_id mit beschreibung für eine neue Aufgabe.");
      }

      // Eine unbekannte project_id verwirft Invoice Ninja still und legt die Aufgabe ohne Projekt an.
      const project = (await ninja.get<{ data: Ninja }>(`/projects/${projekt_id}`)).data;
      if (project.is_deleted || project.archived_at) {
        return f.errorResult(`Projekt ${projekt_id} ist archiviert oder gelöscht. Es wurde nichts eingetragen.`);
      }
      const task = await createTask(ninja, { project_id: projekt_id, description: beschreibung, time_log: serializeLog([entry]) });
      await notify(message(task.id));
      // Aus der Antwort, weil Invoice Ninja Zeiten beim Speichern runden kann.
      return f.result({ angelegt: taskDetail(task, zone, now), zeitzone: zone });
    },
  );
}
