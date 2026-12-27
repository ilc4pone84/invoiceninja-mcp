// Schreibende Werkzeuge für Zeiten.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NinjaError, type NinjaClient } from "../ninja.js";
import type { Notifier } from "../notify.js";
import { checkEntry, localToUnix, serializeLog } from "../timeedit.js";
import { seconds, type Entry } from "../timelog.js";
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
        "Trägt eine vergangene Zeit nach und legt dafür in einem aktiven Projekt eine neue Aufgabe an. Vorhandene Aufgaben ändert das Werkzeug nicht. Die Projekt-ID steht in projekte_auflisten.",
      inputSchema: {
        projekt_id: id,
        beschreibung: z.string().trim().min(1).max(2000).describe("Text der neuen Aufgabe"),
        beginn: localTime,
        ende: localTime,
        text: z.string().max(2000).default("").describe("Text des Zeiteintrags"),
        abrechenbar: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    async ({ projekt_id, beschreibung, beginn, ende, text, abrechenbar }) => {
      const now = nowSeconds();
      const entry: Entry = { start: localToUnix(beginn, zone), end: localToUnix(ende, zone), text, billable: abrechenbar };
      checkEntry(entry, now);
      // Eine unbekannte project_id verwirft Invoice Ninja still und legt die Aufgabe ohne Projekt an.
      const project = (await ninja.get<{ data: Ninja }>(`/projects/${projekt_id}`)).data;
      if (project.is_deleted || project.archived_at) {
        return f.errorResult(`Projekt ${projekt_id} ist archiviert oder gelöscht. Es wurde nichts eingetragen.`);
      }
      const task = await createTask(ninja, { project_id: projekt_id, description: beschreibung, time_log: serializeLog([entry]) });
      await notify(`Zeit nachgetragen: Aufgabe ID ${task.id}, ${fmtHours(seconds(entry, now))} h`);
      // Aus der Antwort, weil Invoice Ninja Zeiten beim Speichern runden kann.
      return f.result({ angelegt: taskDetail(task, zone, now), zeitzone: zone });
    },
  );
}
