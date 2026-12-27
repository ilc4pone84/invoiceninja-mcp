// Abrechnen über HTTP mit dem MCP-Client des SDK gegen eine nachgebaute Invoice-Ninja-API.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { NinjaClient } from "../src/ninja.js";
import { createHttpServer } from "../src/server.js";

type Row = Record<string, unknown>;
const ts = (iso: string) => Date.parse(iso) / 1000;
const log = (day: string, hours: number, billable = true) => [ts(`${day}T08:00:00Z`), ts(`${day}T08:00:00Z`) + hours * 3600, "", billable];
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

const client = { id: "c1", name: "Kunde Eins" };
const projects: Record<string, Row> = {
  p1: { id: "p1", name: "Relaunch", client_id: "c1", client, custom_value1: "Time & Material", task_rate: 90 },
  fest: { id: "fest", name: "Shop", client_id: "c1", client, custom_value1: "Festpreis", task_rate: 90 },
  leer: { id: "leer", name: "Alt", client_id: "c1", client, custom_value1: "", task_rate: 90 },
  weg: { id: "weg", name: "Weg", client_id: "c1", client, custom_value1: "Time & Material", is_deleted: true },
};
const invoices: Record<string, Row> = {
  r1: { id: "r1", number: "RE-2026-004", status_id: "5", line_items: [{ task_id: "alt1" }, { notes: "Pauschale", task_id: "" }] },
  r2: { id: "r2", number: "RE-2026-005", status_id: "2", line_items: [] },
};

let calls: Array<{ method: string; url: URL; body?: Row }> = [];
let notes: string[] = [];
let tasks: Row[] = [];

const task = (id: string, time_log: unknown, extra: Row = {}): Row => ({
  id, number: id.toUpperCase(), description: `Text ${id}`, client_id: "c1", project_id: "p1", rate: 0, invoice_id: "", time_log: JSON.stringify(time_log), ...extra,
});
/** Aufgabe mit den eingebetteten Objekten wie bei include= */
const embedded = (t: Row): Row => ({ ...t, client, project: projects[String(t.project_id)], invoice: invoices[String(t.invoice_id)] });

const fakeNinja = (async (u: string, init: RequestInit) => {
  const url = new URL(u);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  const path = url.pathname.replace("/api/v1", "");
  const project = projects[path.match(/^\/projects\/(\w+)$/)?.[1] ?? ""];
  if (method === "GET" && project) return reply({ data: project });
  if (method === "GET" && path === "/tasks") return reply({ data: tasks.filter((t) => t.project_id === url.searchParams.get("project_tasks")).map(embedded) });
  return reply({ message: "nope" }, 404);
}) as typeof fetch;

let base: string;
let close: () => void;

beforeAll(async () => {
  const cfg = loadConfig({ INVOICENINJA_URL: "http://ninja", INVOICENINJA_API_TOKEN: "t", AUTH_MODE: "none", ALLOW_INSECURE_NO_AUTH: "1" });
  const ninja = new NinjaClient({ baseUrl: cfg.ninjaUrl, token: "t", fetchImpl: fakeNinja });
  const http = createHttpServer(cfg, ninja, async (m) => void notes.push(m), async () => ({ email: "test" }));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  close = () => http.close();
});
afterAll(() => close());
beforeEach(() => {
  calls = [];
  notes = [];
  tasks = [
    task("t1", [log("2026-11-10", 2), log("2026-11-11", 0.5, false)]),
    task("t2", [log("2026-11-21", 1.5)], { rate: 80 }),
    task("spaet", [log("2026-11-30", 1), log("2026-12-01", 3)]),
    task("alt1", [log("2026-10-05", 4)], { invoice_id: "r1" }),
    task("fertig", [log("2026-10-06", 5)], { invoice_id: "r2" }),
  ];
});

async function call(name: string, args: Row) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const r = await c.callTool({ name, arguments: args });
  await c.close();
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  return { isError: Boolean(r.isError), text, data: r.isError ? undefined : JSON.parse(text.slice(text.indexOf("\n"))) };
}
const writes = () => calls.filter((x) => x.method !== "GET");

describe("abrechnung_vorschau", () => {
  it("zeigt Abrechenbares mit Summe, Storniertes getrennt und Ausgelassenes mit Grund", async () => {
    const r = await call("abrechnung_vorschau", { projekt_id: "p1", bis: "2026-11-30" });
    expect(r.data).toEqual({
      projekt: "Relaunch",
      projekt_id: "p1",
      kunde: "Kunde Eins",
      stichtag: "2026-11-30",
      abrechenbar: {
        aufgaben: [
          { aufgabe_id: "t1", nummer: "T1", text: "Text t1", stunden: 2, satz: 90, betrag: 180, nicht_abrechenbare_stunden: 0.5 },
          { aufgabe_id: "t2", nummer: "T2", text: "Text t2", stunden: 1.5, satz: 80, betrag: 120, hinweis: "Eigener Satz der Aufgabe, das Projekt hat 90." },
        ],
        stunden: 3.5,
        betrag: 300,
        leistungszeitraum: "10.–21.11.2026",
      },
      neu_abrechenbar: [
        {
          rechnung_id: "r1",
          rechnung_nummer: "RE-2026-004",
          grund: "storniert",
          aufgaben: [{ aufgabe_id: "alt1", nummer: "ALT1", text: "Text alt1", stunden: 4, satz: 90, betrag: 360 }],
          stunden: 4,
          betrag: 360,
          leistungszeitraum: "05.10.2026",
          hinweis: expect.stringMatching(/^1 Positionen dieser Rechnung hängen an keiner Aufgabe/),
        },
      ],
      ausgelassen: [{ aufgabe_id: "spaet", nummer: "SPAET", beschreibung: "Text spaet", grund: "Hat Zeiten nach dem 2026-11-30: 1,00 h davor, 3,00 h danach." }],
      schon_auf_rechnung_oder_entwurf: 1,
      zeitzone: "Europe/Berlin",
    });
    expect(calls.map((x) => x.url.pathname)).toEqual(["/api/v1/projects/p1", "/api/v1/tasks"]);
    expect(Object.fromEntries(calls[1]!.url.searchParams)).toMatchObject({ project_tasks: "p1", status: "active,archived", include: "client,project,status,invoice" });
    expect(writes()).toEqual([]);
  });

  it("nimmt ohne Stichtag alles Offene und zeigt ein leeres Projekt ohne Zeitraum", async () => {
    expect((await call("abrechnung_vorschau", { projekt_id: "p1" })).data.abrechenbar).toMatchObject({ stunden: 7.5, leistungszeitraum: "10.11.–01.12.2026" });
    tasks = [];
    expect((await call("abrechnung_vorschau", { projekt_id: "p1" })).data.abrechenbar).toEqual({ aufgaben: [], stunden: 0, betrag: 0 });
  });

  it("lehnt ein ungültiges Datum vor dem ersten Aufruf ab", async () => {
    expect((await call("abrechnung_vorschau", { projekt_id: "p1", bis: "2026-02-30" })).text).toMatch(/Ungültiges Datum/);
    expect(calls).toEqual([]);
  });
});

describe.each([["abrechnung_vorschau", {}]])("%s prüft das Projekt", (name, args) => {
  it.each([
    ["Festpreis", "fest", /rechnung_entwurf_anlegen/],
    ["fehlende Abrechnungsart", "leer", /projekt_aendern/],
    ["gelöschtes Projekt", "weg", /gelöscht/],
  ])("%s", async (_, projekt_id, message) => {
    const r = await call(name, { projekt_id, ...args });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(calls).toHaveLength(1);
    expect(notes).toEqual([]);
  });
});
