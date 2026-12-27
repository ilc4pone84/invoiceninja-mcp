// Abrechnen über HTTP mit dem MCP-Client des SDK gegen eine nachgebaute Invoice-Ninja-API.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { NinjaClient } from "../src/ninja.js";
import { createHttpServer } from "../src/server.js";
import { inTurn, inTurnAll } from "../src/tools/safewrite.js";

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
  neu1: { id: "neu1", number: "", status_id: "1", line_items: [] },
  r1: { id: "r1", number: "RE-2026-004", status_id: "5", line_items: [{ task_id: "alt1" }, { notes: "Pauschale", task_id: "" }] },
  r2: { id: "r2", number: "RE-2026-005", status_id: "2", line_items: [] },
  r3: { id: "r3", number: "RE-2026-006", status_id: "2", is_deleted: true, line_items: [] },
};

let calls: Array<{ method: string; url: URL; body?: Row }> = [];
let notes: string[] = [];
let tasks: Row[] = [];
/** Antwort auf POST /invoices, danach verknüpft link die Aufgaben wie Invoice Ninja */
let onPost: (body: Row) => Response;
let link: (body: Row) => void;
/** Hält die Aufgaben eines Projekts auf, nachdem sie gelesen sind. So überschneiden sich gleichzeitige Aufrufe sicher. */
let afterRead = async () => {};
const created = (body: Row) => reply({ data: { id: "neu1", status_id: "1", amount: 300, ...body } });
const linkAll = (body: Row) => {
  const ids = (body.line_items as Row[]).map((li) => li.task_id);
  tasks = tasks.map((t) => (ids.includes(t.id) ? { ...t, invoice_id: "neu1" } : t));
};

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
  if (method === "GET" && path === "/tasks") {
    const wanted = url.searchParams.get("project_tasks");
    const answer = reply({ data: tasks.filter((t) => !wanted || t.project_id === wanted).map(embedded) });
    if (wanted) await afterRead();
    return answer;
  }
  if (method === "POST" && path === "/invoices") {
    link(body);
    return onPost(body);
  }
  const single = tasks.find((t) => path === `/tasks/${t.id}`);
  if (single) return reply({ data: embedded({ ...single, ...body }) });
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
  onPost = created;
  link = linkAll;
  afterRead = async () => {};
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
    expect(calls[0]!.url.searchParams.get("include")).toBe("client");
    expect(Object.fromEntries(calls[1]!.url.searchParams)).toMatchObject({ project_tasks: "p1", status: "active,archived", include: "client,project,status,invoice", sort: "id|asc" });
    expect(writes()).toEqual([]);
  });

  it("nimmt ohne Stichtag alles Offene und zeigt ein leeres Projekt ohne Zeitraum", async () => {
    expect((await call("abrechnung_vorschau", { projekt_id: "p1" })).data.abrechenbar).toMatchObject({ stunden: 7.5, leistungszeitraum: "10.11.–01.12.2026" });
    tasks = [];
    expect((await call("abrechnung_vorschau", { projekt_id: "p1" })).data.abrechenbar).toEqual({ aufgaben: [], stunden: 0, betrag: 0 });
  });

  it("nennt bei einer gelöschten Rechnung das Löschen als Grund, nicht ihren Status", async () => {
    tasks = [task("alt2", [log("2026-10-05", 4)], { invoice_id: "r3" })];
    const released = (await call("abrechnung_vorschau", { projekt_id: "p1" })).data.neu_abrechenbar;
    expect(released).toMatchObject([{ rechnung_id: "r3", grund: "gelöscht", stunden: 4 }]);
    expect(released[0]).not.toHaveProperty("hinweis"); // r3 hat keine Positionen ohne Aufgabe
  });

  it("trennt die Aufgaben mehrerer nicht mehr gültiger Rechnungen", async () => {
    tasks = [
      task("alt1", [log("2026-10-05", 4)], { invoice_id: "r1" }),
      task("alt2", [log("2026-10-06", 1)], { invoice_id: "r3" }),
      task("alt3", [log("2026-10-07", 2)], { invoice_id: "r1" }),
    ];
    expect((await call("abrechnung_vorschau", { projekt_id: "p1" })).data.neu_abrechenbar).toMatchObject([
      { rechnung_id: "r1", aufgaben: [{ aufgabe_id: "alt1" }, { aufgabe_id: "alt3" }], stunden: 6 },
      { rechnung_id: "r3", aufgaben: [{ aufgabe_id: "alt2" }], stunden: 1 },
    ]);
  });

  it("weist auf eine unvollständige Vorschau hin", async () => {
    tasks = Array.from({ length: 5001 }, () => task("fertig", [], { invoice_id: "r2" }));
    expect((await call("abrechnung_vorschau", { projekt_id: "p1" })).data.hinweis).toBe("Mehr als 5000 Aufgaben, Vorschau unvollständig");
  });

  it("lehnt ein ungültiges Datum vor dem ersten Aufruf ab", async () => {
    expect((await call("abrechnung_vorschau", { projekt_id: "p1", bis: "2026-02-30" })).text).toMatch(/Ungültiges Datum/);
    expect(calls).toEqual([]);
  });
});

describe("rechnung_aus_zeiten_anlegen", () => {
  const args = { projekt_id: "p1", aufgabe_ids: ["t1", "t2"], bis: "2026-11-30" };

  it("legt einen Entwurf mit verknüpften Aufgaben an und prüft die Verknüpfung", async () => {
    const r = await call("rechnung_aus_zeiten_anlegen", { ...args, faellig: "2026-12-14", private_notiz: "intern" });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual(["GET /api/v1/projects/p1", "GET /api/v1/tasks", "POST /api/v1/invoices", "GET /api/v1/tasks"]);
    expect(writes()[0]!.body).toEqual({
      client_id: "c1",
      project_id: "p1",
      custom_value1: "10.–21.11.2026",
      due_date: "2026-12-14",
      private_notes: "Angelegt von Claude über MCP\nintern",
      line_items: [
        { type_id: "2", task_id: "t1", notes: "Text t1", quantity: 2, cost: 90 },
        { type_id: "2", task_id: "t2", notes: "Text t2", quantity: 1.5, cost: 80 },
      ],
    });
    expect(r.data).toMatchObject({ angelegt: { id: "neu1", status: "Entwurf", leistungszeitraum: "10.–21.11.2026" }, stunden: 3.5 });
    expect(r.data).not.toHaveProperty("warnung");
    expect(notes).toEqual(["Rechnungsentwurf aus Zeiten: ID neu1, 3,50 h, Betrag 300.00"]);
  });

  it("übernimmt einen angegebenen Leistungszeitraum und zählt doppelte IDs einmal", async () => {
    await call("rechnung_aus_zeiten_anlegen", { ...args, aufgabe_ids: ["t1", "t1"], leistungszeitraum: "November 2026" });
    expect(writes()[0]!.body).toMatchObject({ custom_value1: "November 2026", line_items: [{ task_id: "t1" }] });
  });

  it.each([["leeren", ""], ["nur aus Leerzeichen bestehenden", "  "]])("lehnt einen %s Leistungszeitraum ab", async (_, leistungszeitraum) => {
    expect((await call("rechnung_aus_zeiten_anlegen", { ...args, leistungszeitraum })).isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("rechnet Zeit einer stornierten Rechnung ab, wenn die Aufgabe genannt ist", async () => {
    const r = await call("rechnung_aus_zeiten_anlegen", { ...args, aufgabe_ids: ["alt1"] });
    expect(r.isError).toBe(false);
    expect(writes()[0]!.body).toMatchObject({ line_items: [{ task_id: "alt1", quantity: 4 }] });
  });

  it("schreibt nichts, wenn eine Aufgabe nicht passt, und nennt jeden Grund", async () => {
    const r = await call("rechnung_aus_zeiten_anlegen", { ...args, aufgabe_ids: ["t1", "fertig", "spaet", "fremd"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Aufgabe fertig: Ist schon abgerechnet.");
    expect(r.text).toContain("Aufgabe spaet: Hat Zeiten nach dem 2026-11-30");
    expect(r.text).toContain("Aufgabe fremd: Gehört nicht zu diesem Projekt");
    expect(r.text).not.toContain("Aufgabe t1:");
    expect(writes()).toEqual([]);
    expect(notes).toEqual([]);
  });

  const pause = () => new Promise<void>((r) => setTimeout(r, 200));

  it("rechnet bei zwei gleichzeitigen Aufrufen nur einmal ab", async () => {
    afterRead = pause;
    const rs = await Promise.all([call("rechnung_aus_zeiten_anlegen", args), call("rechnung_aus_zeiten_anlegen", { ...args, aufgabe_ids: ["t2", "t1"] })]);
    expect(rs.map((r) => r.isError).sort()).toEqual([false, true]);
    expect(rs.find((r) => r.isError)!.text).toContain("Steht schon in einem Rechnungsentwurf");
    expect(writes()).toHaveLength(1);
  });

  it("blockiert sich bei entgegengesetzter Reihenfolge der Aufgaben nicht, wenn eine schon belegt ist", async () => {
    let release = () => {};
    const busy = inTurn("t2", () => new Promise<void>((r) => (release = r)));
    const both = Promise.all([inTurnAll(["t2", "t1"], async () => "a"), inTurnAll(["t1", "t2"], async () => "b")]);
    await new Promise((r) => setTimeout(r, 0)); // beide warten jetzt
    release();
    await busy;
    expect(await both).toEqual(["a", "b"]);
  });

  it("lässt während des Abrechnens keine Zeit in dieselbe Aufgabe nachtragen", async () => {
    afterRead = pause;
    const billing = call("rechnung_aus_zeiten_anlegen", args);
    while (!calls.some((x) => x.url.searchParams.has("project_tasks"))) await new Promise((r) => setTimeout(r, 5));
    const booked = await call("zeit_nachtragen", { aufgabe_id: "t1", beginn: "2026-01-05T09:00", ende: "2026-01-05T10:00" });
    expect(booked.text).toContain("Sie steht in einem Rechnungsentwurf.");
    expect((await billing).isError).toBe(false);
    expect(writes().map((x) => x.method)).toEqual(["POST"]);
  });

  it("warnt, wenn eine Aufgabe nicht am Entwurf hängt", async () => {
    link = (body) => linkAll({ line_items: (body.line_items as Row[]).slice(0, 1) });
    // alt1 hängt danach noch an ihrer stornierten Rechnung
    const r = await call("rechnung_aus_zeiten_anlegen", { ...args, aufgabe_ids: ["t1", "t2", "alt1"] });
    expect(r.data.warnung).toMatch(/^Nicht mit dem Entwurf verknüpft: Aufgabe t2, alt1\./);
    expect(notes[1]).toMatch(/^WARNUNG: Rechnungsentwurf neu1/);
  });

  it("warnt bei falschem Status und wenn die Kontrolle scheitert, nennt den Entwurf aber", async () => {
    onPost = (body) => {
      tasks = null as unknown as Row[]; // jede weitere Abfrage der Aufgaben scheitert
      return reply({ data: { id: "neu1", amount: 300, ...body, status_id: "2" } });
    };
    const r = await call("rechnung_aus_zeiten_anlegen", args);
    expect(r.data.angelegt.id).toBe("neu1");
    expect(r.data.warnung).toMatch(/Status 2 statt Entwurf.*ließ sich nicht prüfen/);
    expect(notes).toHaveLength(2);
  });

  it("sagt bei unklarem Ausgang, dass der Entwurf bestehen kann, und wiederholt nichts", async () => {
    onPost = () => reply({ message: "Bad Gateway" }, 502);
    const r = await call("rechnung_aus_zeiten_anlegen", args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Unklar, ob der Entwurf angelegt wurde .*rechnungen_auflisten/);
    expect(writes()).toHaveLength(1);
    expect(notes).toEqual([]);
  });

  it("gibt eine klare Ablehnung von Invoice Ninja unverändert zurück", async () => {
    onPost = () => reply({ message: "The given data was invalid." }, 422);
    expect((await call("rechnung_aus_zeiten_anlegen", args)).text).toMatch(/^Invoice Ninja antwortet 422/);
  });
});

describe.each<[string, Row]>([
  ["abrechnung_vorschau", {}],
  ["rechnung_aus_zeiten_anlegen", { aufgabe_ids: ["t1"] }],
])("%s prüft das Projekt", (name, args) => {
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
