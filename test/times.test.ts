// Aufgaben und Zeiten über HTTP mit dem MCP-Client des SDK gegen eine nachgebaute Invoice-Ninja-API.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { NinjaClient } from "../src/ninja.js";
import { createHttpServer } from "../src/server.js";

type Row = Record<string, unknown>;
const NOW = "2026-12-15T12:00:00Z";
const ts = (iso: string) => Date.parse(iso) / 1000;
const log = (...entries: unknown[][]) => JSON.stringify(entries);

const client = { id: "c1", name: "Kunde Eins" };
const project = { id: "p1", name: "Relaunch", task_rate: 90, budgeted_hours: 5, budgeted_amount: 400 };
const task = (id: string, extra: Row): Row => ({ id, number: id.toUpperCase(), client_id: "c1", client, project_id: "p1", project, invoice_id: "", rate: 0, is_running: false, ...extra });

const tasks: Record<string, Row> = {
  t1: task("t1", {
    description: "Startseite",
    status_id: "s1",
    status: { id: "s1", name: "In Arbeit" },
    time_log: log([ts("2026-12-10T08:00:07Z"), ts("2026-12-10T10:00:07Z"), "Entwurf", true], [ts("2026-12-11T08:00:00Z"), ts("2026-12-11T08:30:00Z"), "Telefonat", false]),
  }),
  // is_running fehlt, wenn die Aufgabe mit start=true angelegt wurde
  t2: task("t2", { description: "Läuft", time_log: log([ts("2026-12-15T11:00:00Z"), 0]) }),
  t3: task("t3", { description: "Kaputt", time_log: "[[1," }),
  t5: task("t5", { archived_at: ts("2026-12-12T08:00:00Z"), is_deleted: true, invoice_id: "r1", invoice: { id: "r1", status_id: "5" }, time_log: "" }),
};

const statuses = [
  { id: "s1", name: "In Arbeit" },
  { id: "s2", name: "Fertig" },
  { id: "s3", name: "fertig " },
];
// Je Eintrag eine Antwortseite von GET /tasks
let pages: Row[][] = [];
let calls: Array<{ method: string; url: URL }> = [];
let notes: string[] = [];

const fakeNinja = (async (u: string, init: RequestInit) => {
  const url = new URL(u);
  calls.push({ method: init.method ?? "GET", url });
  const path = url.pathname.replace("/api/v1", "");
  const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
  const list = (data: Row[], page: number, total_pages: number) =>
    ok({ data, meta: { pagination: { total: 40, count: data.length, per_page: 25, current_page: page, total_pages } } });
  if (path === "/task_statuses") return list(statuses, 1, 1);
  if (path === "/tasks") {
    const page = Number(url.searchParams.get("page"));
    return list(pages[page - 1] ?? [], page, pages.length);
  }
  const m = path.match(/^\/tasks\/(\w+)$/);
  if (m && tasks[m[1]!]) return ok({ data: tasks[m[1]!] });
  return new Response(JSON.stringify({ message: "nope" }), { status: 404 });
}) as typeof fetch;

let base: string;
const closers: Array<() => void> = [];

/** Startet einen Server und gibt seine Adresse zurück. */
async function serve(env: Record<string, string> = {}) {
  const cfg = loadConfig({ ...env, INVOICENINJA_URL: "http://ninja", INVOICENINJA_API_TOKEN: "t", AUTH_MODE: "none", ALLOW_INSECURE_NO_AUTH: "1" });
  const ninja = new NinjaClient({ baseUrl: cfg.ninjaUrl, token: "t", fetchImpl: fakeNinja });
  const http = createHttpServer(cfg, ninja, async (m) => void notes.push(m), async () => ({ email: "test" }));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  closers.push(() => http.close());
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  base = await serve();
});
afterAll(() => closers.forEach((close) => close()));
beforeEach(() => {
  calls = [];
  notes = [];
  pages = [[tasks.t1!, tasks.t2!, tasks.t3!]];
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  // Kein Werkzeug dieser Datei schreibt.
  expect(calls.every((x) => x.method === "GET")).toBe(true);
  expect(notes).toEqual([]);
});

async function call(name: string, args: Row, server = base) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${server}/mcp`)));
  const r = await c.callTool({ name, arguments: args });
  await c.close();
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  return { isError: Boolean(r.isError), text, data: r.isError ? undefined : JSON.parse(text.slice(text.indexOf("\n"))) };
}

describe("aufgabe_anzeigen", () => {
  it("zeigt jeden Eintrag auf die Sekunde", async () => {
    const r = await call("aufgabe_anzeigen", { aufgabe_id: "t1" });
    expect(calls[0]!.url.pathname).toBe("/api/v1/tasks/t1");
    expect(calls[0]!.url.searchParams.get("include")).toBe("client,project,status,invoice");
    expect(r.data).toEqual({
      aufgabe: {
        id: "t1",
        nummer: "T1",
        beschreibung: "Startseite",
        kunde: "Kunde Eins",
        kunde_id: "c1",
        projekt: "Relaunch",
        projekt_id: "p1",
        status: "In Arbeit",
        stand: "offen",
        stunden_abrechenbar: 2,
        stunden_nicht_abrechenbar: 0.5,
        eintraege: [
          { beginn: "2026-12-10T09:00:07+01:00", ende: "2026-12-10T11:00:07+01:00", stunden: 2, text: "Entwurf", abrechenbar: true },
          { beginn: "2026-12-11T09:00:00+01:00", ende: "2026-12-11T09:30:00+01:00", stunden: 0.5, text: "Telefonat", abrechenbar: false },
        ],
      },
      zeitzone: "Europe/Berlin",
    });
  });

  it("zählt einen laufenden Timer bis jetzt", async () => {
    const { aufgabe } = (await call("aufgabe_anzeigen", { aufgabe_id: "t2" })).data;
    expect(aufgabe).toMatchObject({ laeuft_seit: "2026-12-15T12:00:00+01:00", stunden_abrechenbar: 1 });
    expect(aufgabe.eintraege[0].ende).toBe("läuft");
  });

  it("zeigt eine Aufgabe mit unlesbaren Zeiten samt Fehler", async () => {
    const { aufgabe } = (await call("aufgabe_anzeigen", { aufgabe_id: "t3" })).data;
    expect(aufgabe).toMatchObject({ beschreibung: "Kaputt", zeiten_fehler: "Zeitdaten unlesbar", eintraege: [] });
    expect(aufgabe).not.toHaveProperty("stunden_abrechenbar");
  });

  it("nennt Rechnung, Hinweis zum Stand, Archivierung und Löschung", async () => {
    const { aufgabe } = (await call("aufgabe_anzeigen", { aufgabe_id: "t5" })).data;
    expect(aufgabe).toMatchObject({ stand: "offen", stand_hinweis: "Die Rechnung ist storniert.", rechnung_id: "r1", archiviert: true, geloescht: true });
  });

  it("rechnet Ortszeiten in der eingestellten Zeitzone", async () => {
    const r = await call("aufgabe_anzeigen", { aufgabe_id: "t2" }, await serve({ TIMEZONE: "America/New_York" }));
    expect(r.data).toMatchObject({ zeitzone: "America/New_York", aufgabe: { laeuft_seit: "2026-12-15T06:00:00-05:00" } });
  });
});

describe("aufgaben_auflisten", () => {
  const query = () => Object.fromEntries(calls.find((x) => x.url.pathname === "/api/v1/tasks")!.url.searchParams);

  it("listet standardmäßig aktive Aufgaben ohne Rechnung", async () => {
    const r = await call("aufgaben_auflisten", {});
    expect(query()).toEqual({ client_status: "uninvoiced", status: "active", include: "client,project,status,invoice", sort: "date|desc", page: "1", per_page: "25" });
    expect(r.data.aufgaben.map((t: Row) => t.id)).toEqual(["t1", "t2", "t3"]);
    expect(r.data.aufgaben[0]).not.toHaveProperty("eintraege");
    expect(r.data.seiten).toEqual({ gesamt: 40, seite: 1, seiten: 1 });
    expect(r.data).not.toHaveProperty("hinweise");
  });

  it("übersetzt Filter und Seite", async () => {
    await call("aufgaben_auflisten", { projekt_id: "p1", kunde_id: "c1", stand: "mit_rechnung", suche: "0042", seite: 2, pro_seite: 10 });
    expect(query()).toMatchObject({ project_tasks: "p1", client_id: "c1", client_status: "invoiced", filter: "0042", page: "2", per_page: "10" });
  });

  it("löst den Status nach Name auf, ohne Groß- und Kleinschreibung", async () => {
    const r = await call("aufgaben_auflisten", { status: "in arbeit", stand: "alle" });
    expect(query()).toMatchObject({ task_status: "s1", client_status: "all" });
    expect(r.data.hinweise).toEqual(["Mit Aufgabenstatus erscheinen nur Aufgaben ohne Rechnung."]);
  });

  it("fragt bei doppeltem Statusnamen nach allen IDs", async () => {
    await call("aufgaben_auflisten", { status: "Fertig" });
    expect(query().task_status).toBe("s2,s3");
  });

  it("nennt bei unbekanntem Status die vorhandenen, aber nicht im Log", async () => {
    const lines: string[] = [];
    const out = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
    const r = await call("aufgaben_auflisten", { status: "Wartet auf Kunde Müller" }).finally(() => out.mockRestore());
    expect(r.isError).toBe(true);
    expect(r.text).toContain("„Wartet auf Kunde Müller“ gibt es nicht. Vorhanden: In Arbeit, Fertig");
    expect(lines.some((l) => l.includes('"tool":"aufgaben_auflisten"') && l.includes('"ok":false'))).toBe(true);
    expect(lines.join()).not.toMatch(/Müller|In Arbeit/);
    expect(calls.some((x) => x.url.pathname === "/api/v1/tasks")).toBe(false);
  });

  it("lehnt Status zusammen mit mit_rechnung ab", async () => {
    const r = await call("aufgaben_auflisten", { status: "Fertig", stand: "mit_rechnung" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/nur Aufgaben ohne Rechnung/);
    expect(calls).toEqual([]);
  });

  it("findet laufende Timer auf allen Seiten trotz is_running = false und blättert selbst", async () => {
    pages = [[tasks.t1!, tasks.t2!], [tasks.t3!, { ...tasks.t2!, id: "t4" }]];
    const r = await call("aufgaben_auflisten", { stand: "laeuft", seite: 2, pro_seite: 1 });
    expect(query()).not.toHaveProperty("client_status");
    expect(r.data.aufgaben.map((t: Row) => t.id)).toEqual(["t4"]);
    expect(r.data.seiten).toEqual({ gesamt: 2, seite: 2, seiten: 2 });
    expect(r.data.hinweise).toEqual(["Zeiten unlesbar, Timer nicht geprüft: T3 (t3)"]);
  });

  it("lädt laufende Timer in eindeutiger Reihenfolge und zeigt die neuesten zuerst", async () => {
    const running = (id: string, first: string) => task(id, { time_log: log([ts(first), ts(first) + 60], [ts("2026-12-15T11:00:00Z"), 0]) });
    pages = [[running("mittel", "2026-12-05T08:00:00Z"), running("alt", "2026-12-01T08:00:00Z")], [running("neu", "2026-12-09T08:00:00Z")]];
    const r = await call("aufgaben_auflisten", { stand: "laeuft" });
    expect(calls.map((x) => x.url.searchParams.get("sort"))).toEqual(["id|desc", "id|desc"]);
    expect(r.data.aufgaben.map((t: Row) => t.id)).toEqual(["neu", "mittel", "alt"]);
  });

  it("weist auf eine unvollständige Liste laufender Timer hin", async () => {
    pages = [Array.from({ length: 5000 }, () => tasks.t1!), [tasks.t1!]];
    const r = await call("aufgaben_auflisten", { stand: "laeuft" });
    expect(r.data.hinweise).toEqual(["Mehr als 5000 Aufgaben, Liste unvollständig"]);
  });
});

describe("stunden_auswerten", () => {
  const december = { von: "2026-12-01", bis: "2026-12-31" };

  it("lädt aktive und archivierte Aufgaben aller Seiten und summiert je Projekt", async () => {
    pages = [[tasks.t1!], [tasks.t2!]];
    const r = await call("stunden_auswerten", { ...december, projekt_id: "p1", kunde_id: "c1" });
    const queries = calls.map((x) => Object.fromEntries(x.url.searchParams));
    expect(queries.map((q) => q.page)).toEqual(["1", "2"]);
    expect(queries[0]).toMatchObject({ project_tasks: "p1", client_id: "c1", status: "active,archived", include: "client,project,status,invoice", sort: "id|asc" });
    expect(r.data.zeitzone).toBe("Europe/Berlin");
    expect(r.data.projekte).toHaveLength(1);
    expect(r.data.projekte[0]).toMatchObject({
      projekt: "Relaunch",
      projekt_id: "p1",
      kunde: "Kunde Eins",
      nicht_abrechenbar: 0.5,
      gesamt: 3.5,
      laufende_timer: [{ aufgabe_id: "t2", nummer: "T2", laeuft_seit: "2026-12-15T12:00:00+01:00" }],
    });
    expect(r.data.gesamt).toMatchObject({ nicht_abrechenbar: 0.5, gesamt: 3.5 });
    expect(r.data).not.toHaveProperty("hinweise");
  });

  it("weist auf alles hin, was die Summen verändert", async () => {
    const day = ts("2026-12-10T08:00:00Z");
    pages = [
      [
        tasks.t3!,
        task("rand", { time_log: log([ts("2026-11-30T21:00:00Z"), ts("2026-12-01T01:00:00Z")]) }),
        task("frei", { project_id: "", project: undefined, time_log: log([day, day + 5400]) }),
        task("blind", { invoice_id: "r9", time_log: log([day, day + 3600]) }),
      ],
    ];
    const r = await call("stunden_auswerten", december);
    expect(r.data.hinweise).toEqual([
      expect.stringMatching(/^1 Einträge reichen über den Rand/),
      expect.stringMatching(/^1 Aufgaben ohne Projekt mit 1.5 Stunden/),
      "Zeiten unlesbar, nicht in den Summen: T3 (t3)",
      "1 Aufgaben mit 1 Stunden haben eine Rechnung, die der Server nicht sehen darf. Sie stehen unter 'stand_unbekannt' und zählen in 'gesamt' und im Kontingent mit.",
    ]);
    expect(r.data.gesamt).toMatchObject({ gesamt: 3, stand_unbekannt: { stunden: 1 } });
    // 4 Stunden aus „rand“ und 1 aus „blind“
    expect(r.data.projekte[0].kontingent.stunden.verbraucht).toBe(5);
  });

  it("weist auf unvollständige Summen hin", async () => {
    pages = [Array.from({ length: 5000 }, () => tasks.t1!), [tasks.t1!]];
    const r = await call("stunden_auswerten", december);
    expect(r.data.hinweise).toEqual(["Mehr als 5000 Aufgaben, Summen unvollständig"]);
  });

  it("meldet genau 5000 Aufgaben als vollständig", async () => {
    pages = [Array.from({ length: 5000 }, () => tasks.t1!)];
    expect((await call("stunden_auswerten", december)).data).not.toHaveProperty("hinweise");
  });

  it("erklärt offene Stunden von Aufgaben mit stornierter Rechnung", async () => {
    const day = ts("2026-12-10T08:00:00Z");
    pages = [[tasks.t1!, task("storno", { invoice_id: "r1", invoice: { id: "r1", status_id: "5" }, time_log: log([day, day + 4 * 3600]) })]];
    const { data } = await call("stunden_auswerten", december);
    expect(data.gesamt.offen.stunden).toBe(6);
    expect(data.hinweise).toEqual([expect.stringMatching(/^1 Aufgaben mit 4 Stunden zählen als offen, .* unter 'mit_rechnung'/)]);
  });

  it("begrenzt den Zeitraum mit klarer Meldung", async () => {
    for (const args of [{ von: "2026-01-01", bis: "9999-12-31" }, { von: "0001-01-01", bis: "2026-12-31" }]) {
      const r = await call("stunden_auswerten", args);
      expect(r).toMatchObject({ isError: true, text: "Der Zeitraum muss zwischen 1970-01-01 und 2999-12-31 liegen." });
    }
    expect(calls).toEqual([]);
    expect((await call("stunden_auswerten", { von: "1970-01-01", bis: "2999-12-31" })).data.gesamt.gesamt).toBe(3.5);
  });

  it("lehnt einen verdrehten Zeitraum und ein falsches Datum ab", async () => {
    expect((await call("stunden_auswerten", { von: "2026-12-31", bis: "2026-12-01" })).text).toMatch(/liegt vor/);
    expect((await call("stunden_auswerten", { von: "2026-02-01", bis: "2026-02-30" })).text).toMatch(/Ungültiges Datum/);
    expect(calls).toEqual([]);
  });

  it("nennt Beträge und das überschrittene Kontingent seit Projektbeginn", async () => {
    pages = [[tasks.t1!, task("alt", { time_log: log([ts("2026-10-05T08:00:00Z"), ts("2026-10-05T12:00:00Z")]) })]];
    const r = await call("stunden_auswerten", december);
    expect(r.data.projekte[0]).toMatchObject({
      offen: { stunden: 2, betrag: 180 },
      im_entwurf: { stunden: 0, betrag: 0 },
      kontingent: { stunden: { verbraucht: 6, budget: 5, rest: -1 }, betrag: { verbraucht: 540, budget: 400, rest: -140 } },
    });
    expect(r.data.projekte[0]).not.toHaveProperty("stunden_ohne_satz");
    expect(r.data.projekte[0].kontingent.betrag).not.toHaveProperty("hinweis");
    expect(r.data["beträge"]).toContain("nicht aus der Rechnung");
  });

  it("trennt Stunden und Beträge nach Abrechnungsstand", async () => {
    const day = ts("2026-12-10T08:00:00Z");
    const billed = (id: string, h: number, invoice?: Row) => task(id, { invoice_id: "r1", invoice, time_log: log([day, day + h * 3600]) });
    pages = [[tasks.t1!, billed("entwurf", 3, { id: "r1", status_id: "1" }), billed("bezahlt", 4, { id: "r1", status_id: "4" }), billed("blind", 5)]];
    const { data } = await call("stunden_auswerten", december);
    for (const t of [data.projekte[0], data.gesamt]) {
      expect(t).toMatchObject({
        offen: { stunden: 2, betrag: 180 },
        im_entwurf: { stunden: 3, betrag: 270 },
        abgerechnet: { stunden: 4, betrag: 360 },
        stand_unbekannt: { stunden: 5, betrag: 450 },
        gesamt: 14.5,
      });
    }
  });

  it("weist Stunden aus Festpreisprojekten getrennt aus", async () => {
    pages = [[tasks.t1!, { ...tasks.t1!, id: "fest", project_id: "p2", project: { ...project, id: "p2", name: "Shop", custom_value1: "Festpreis" } }]];
    const { data } = await call("stunden_auswerten", december);
    expect(data.projekte[0]).not.toHaveProperty("festpreis");
    expect(data.projekte[1]).toMatchObject({ projekt: "Shop", offen: { stunden: 0 }, festpreis: { stunden: 2, betrag: 180 } });
    expect(data.gesamt).toMatchObject({ offen: { stunden: 2 }, festpreis: { stunden: 2 }, gesamt: 5 });
  });

  it("nennt bei teils fehlendem Satz den Betrag und die Stunden, die darin fehlen", async () => {
    const day = ts("2026-12-10T08:00:00Z");
    const mixed = (id: string, h: number, rate: number) => task(id, { rate, project: { ...project, task_rate: 0 }, time_log: log([day, day + h * 3600]) });
    pages = [[mixed("mit", 2, 100), mixed("ohne", 1, 0)]];
    const [p] = (await call("stunden_auswerten", december)).data.projekte;
    expect(p.offen).toEqual({ stunden: 3, betrag: 200, davon_ohne_satz: 1 });
    expect(p.stunden_ohne_satz).toEqual({ stunden: 1, betrag: "Standardsatz, nicht berechnet" });
  });

  it("rechnet ohne Satz keinen Betrag und nennt den Vergleich unvollständig", async () => {
    pages = [[{ ...tasks.t1!, project: { ...project, task_rate: 0, budgeted_hours: 0 } }]];
    const [p] = (await call("stunden_auswerten", december)).data.projekte;
    expect(p.offen).toEqual({ stunden: 2, betrag: "Standardsatz, nicht berechnet" });
    expect(p.stunden_ohne_satz).toEqual({ stunden: 2, betrag: "Standardsatz, nicht berechnet" });
    expect(p.kontingent).toEqual({ betrag: { verbraucht: 0, budget: 400, rest: 400, hinweis: expect.stringMatching(/^Unvollständig: 2 Stunden/) } });
  });

  it("lässt den Vergleich ohne Budget weg", async () => {
    pages = [[{ ...tasks.t1!, project: { ...project, budgeted_hours: 0, budgeted_amount: 0 } }]];
    const [p] = (await call("stunden_auswerten", december)).data.projekte;
    expect(p).not.toHaveProperty("kontingent");
  });
});
