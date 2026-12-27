// Zeiten schreiben über HTTP mit dem MCP-Client des SDK gegen eine nachgebaute Invoice-Ninja-API.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { NinjaClient } from "../src/ninja.js";
import { createHttpServer } from "../src/server.js";

type Row = Record<string, unknown>;
const NOW = "2026-12-23T12:00:00Z";
const ts = (iso: string) => Date.parse(iso) / 1000;

const projects: Record<string, Row> = {
  p1: { id: "p1", name: "Relaunch", client_id: "c1" },
  alt1: { id: "alt1", name: "Alt", client_id: "c1", archived_at: 1700000000 },
  weg1: { id: "weg1", name: "Weg", client_id: "c1", is_deleted: true },
};
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const created = (body: Row) => reply({ data: { id: "neu1", number: "0042", client_id: "c1", invoice_id: "", ...body } });

/** before: bei PUT die Aufgabe, wie sie davor gespeichert war */
let calls: Array<{ method: string; url: URL; body?: Row; before?: Row }> = [];
let notes: string[] = [];
let onPost: (body: Row) => Response = created;
let tasks: Record<string, Row> = {};
/** Antwort auf GET /tasks */
let onList: () => Response = () => reply({ data: Object.values(tasks) });
/** Hält die Antwort auf GET /tasks/{id} auf, der Stand darin ist schon gelesen. */
let afterRead = async () => {};
/** Was Invoice Ninja aus dem Body eines PUT speichert. */
let onPut: (body: Row) => Row = (body) => body;
/** Antwort auf PUT, gespeichert ist da schon. */
let putAnswer: (task: Row) => Response = (task) => reply({ data: task });

const fakeNinja = (async (u: string, init: RequestInit) => {
  const url = new URL(u);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  const path = url.pathname.replace("/api/v1", "");
  const project = projects[path.match(/^\/projects\/(\w+)$/)?.[1] ?? ""];
  if (method === "GET" && project) return reply({ data: project });
  if (method === "POST" && path === "/tasks") return onPost(body);
  if (method === "GET" && path === "/tasks") return onList();
  const taskId = path.match(/^\/tasks\/(\w+)$/)?.[1] ?? "";
  if (tasks[taskId] && method === "GET") {
    const answer = reply({ data: tasks[taskId] });
    await afterRead();
    return answer;
  }
  if (tasks[taskId] && method === "PUT") {
    calls.at(-1)!.before = tasks[taskId];
    tasks[taskId] = { ...tasks[taskId], ...onPut(body) };
    return putAnswer(tasks[taskId]);
  }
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
  onList = () => reply({ data: Object.values(tasks) });
  onPut = (body) => body;
  putAnswer = (task) => reply({ data: task });
  afterRead = async () => {};
  tasks = {};
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  puts().forEach(checkPut);
});

async function call(name: string, args: Row) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const r = await c.callTool({ name, arguments: args });
  await c.close();
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  return { isError: Boolean(r.isError), text, data: r.isError ? undefined : JSON.parse(text.slice(text.indexOf("\n"))) };
}

/** Ruft auf und liefert dazu, was im Serverlog steht: alle Zeilen und die zum Werkzeug. */
async function logged(name: string, a: Row) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const r = await call(name, a);
  const lines = JSON.stringify(log.mock.calls);
  const entry = log.mock.calls.map(([l]) => JSON.parse(String(l)) as Row).find((l) => l.event === "tool");
  log.mockRestore();
  expect(lines).toContain(name);
  return { ...r, lines, entry };
}

/** Antworten, nach denen offen ist, ob gespeichert wurde, mit dem Grund im Serverlog */
const UNCLEAR: Array<[string, () => Response, RegExp]> = [
  ["Timeout", () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, /timeout/],
  ["Fehler 502", () => reply({ message: "Bad Gateway" }, 502), /^Invoice Ninja antwortet 502/],
  ["Antwort ohne JSON", () => new Response("<html>", { status: 200 }), /^Invoice Ninja liefert kein JSON/],
];

const LIST = "GET /api/v1/tasks?status=active&sort=id%7Cdesc&per_page=500&page=1";
/** Anfragen ohne das Laden der Liste */
const single = () => calls.filter((x) => !x.url.pathname.endsWith("/tasks") || x.method !== "GET");
const posts = () => calls.filter((x) => x.method === "POST");
const puts = () => calls.filter((x) => x.method === "PUT");
const sentLog = () => JSON.parse(String(puts()[0]!.body!.time_log));

/**
 * Läuft nach jedem Test für jedes PUT: genau Nummer und time_log, und höchstens ein Eintrag ist neu, geändert oder entfernt.
 * Sonst löscht Invoice Ninja Zeiten oder vergibt eine neue Nummer.
 */
function checkPut({ body, before }: (typeof calls)[number]) {
  expect(Object.keys(body!).sort()).toEqual(["number", "time_log"]);
  expect(body!.number).toBe(before!.number);
  const added = (JSON.parse(String(body!.time_log)) as unknown[][]).map((e) => JSON.stringify(e));
  const missing = (JSON.parse(String(before!.time_log || "[]")) as unknown[][])
    .map(([start, end, text = "", billable = true]) => JSON.stringify([start, end || 0, text, billable]))
    .filter((e) => {
      const i = added.indexOf(e);
      if (i >= 0) added.splice(i, 1);
      return i < 0;
    });
  expect(missing.length, `fehlende Einträge: ${missing}`).toBeLessThanOrEqual(1);
  expect(added.length, `neue Einträge: ${added}`).toBeLessThanOrEqual(1);
}

describe("zeit_nachtragen in einer neuen Aufgabe", () => {
  const args = { projekt_id: "p1", beschreibung: "Startseite", beginn: "2026-12-22T09:00", ende: "2026-12-22T11:30" };
  const start = ts("2026-12-22T08:00:00Z");
  const end = ts("2026-12-22T10:30:00Z");

  it("prüft das Projekt, legt die Aufgabe an und meldet sie ohne Namen und Texte", async () => {
    const r = await call("zeit_nachtragen", { ...args, text: "Entwurf" });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)).toEqual(["GET /api/v1/projects/p1", LIST, "POST /api/v1/tasks"]);
    const body = posts()[0]!.body!;
    expect(body).toEqual({ project_id: "p1", description: "Startseite", time_log: expect.any(String) });
    expect(JSON.parse(String(body.time_log))).toEqual([[start, end, "Entwurf", true]]);
    expect(notes).toEqual(["Zeit nachgetragen: Aufgabe ID neu1, 2,50 h"]);
    expect(r.data).toMatchObject({
      angelegt: {
        id: "neu1",
        nummer: "0042",
        projekt_id: "p1",
        stunden_abrechenbar: 2.5,
        eintraege: [{ beginn: "2026-12-22T09:00:00+01:00", ende: "2026-12-22T11:30:00+01:00", stunden: 2.5, text: "Entwurf", abrechenbar: true }],
      },
      zeitzone: "Europe/Berlin",
    });
  });

  it("trägt nicht abrechenbare Zeit ein", async () => {
    await call("zeit_nachtragen", { ...args, abrechenbar: false });
    expect(JSON.parse(String(posts()[0]!.body!.time_log))).toEqual([[start, end, "", false]]);
  });

  it("bleibt nach dem Anlegen ohne Fehler, wenn die Antwort unlesbar ist, und meldet die gesendete Dauer", async () => {
    onPost = (body) => created({ ...body, time_log: "kaputt" });
    const r = await call("zeit_nachtragen", args);
    expect(r.isError).toBe(false);
    expect(r.data.angelegt.zeiten_fehler).toBe("Zeitdaten unlesbar");
    expect(r.data.hinweis).toMatch(/andere Zeiten gespeichert/);
    expect(notes).toEqual(["Zeit nachgetragen: Aufgabe ID neu1, 2,50 h"]);
  });

  it.each([["unbekanntes", "nix", /404/], ["archiviertes", "alt1", /archiviert oder gelöscht/], ["gelöschtes", "weg1", /archiviert oder gelöscht/]])(
    "legt für ein %s Projekt nichts an",
    async (_, projekt_id, message) => {
      const r = await call("zeit_nachtragen", { ...args, projekt_id });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(message);
      expect(posts()).toEqual([]);
      expect(notes).toEqual([]);
    },
  );

  it.each([
    ["Ende vor Beginn", { ende: "2026-12-22T08:00" }, /nach dem Beginn/],
    ["Zukunft", { ende: "2026-12-23T13:01" }, /Zukunft/],
    ["Beginn vor 1970", { beginn: "1926-12-22T09:00" }, /1970/],
    ["doppelte Stunde", { beginn: "2026-10-25T02:30" }, /doppelt/],
    ["Zeit mit Versatz", { beginn: "2026-12-22T09:00+01:00" }, /ohne Versatz/],
    ["leere Beschreibung", { beschreibung: " " }, /beschreibung/],
  ])("lehnt ohne Anfrage ab: %s", async (_, wrong, message) => {
    const r = await call("zeit_nachtragen", { ...args, ...wrong });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(calls).toEqual([]);
    expect(notes).toEqual([]);
  });

  it.each(UNCLEAR)("verlangt nach unklarem Ausgang einen Blick in die Aufgaben: %s", async (_, answer, reason) => {
    onPost = answer;
    const r = await logged("zeit_nachtragen", { ...args, text: "Geheimtext" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Unklar, ob die Aufgabe angelegt wurde.*aufgaben_auflisten/);
    expect(r.entry).toMatchObject({ ok: false, error: expect.stringMatching(reason) });
    expect(r.lines).not.toMatch(/Geheim/);
    expect(posts()).toHaveLength(1);
    expect(notes).toEqual([]);
  });

  it("gibt eine klare Ablehnung unverändert weiter", async () => {
    onPost = () => reply({ message: "Ungültig" }, 422);
    const r = await call("zeit_nachtragen", args);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Invoice Ninja antwortet 422: Ungültig");
  });
});

describe("zeit_nachtragen in einer vorhandenen Aufgabe", () => {
  const args = { aufgabe_id: "t1", beginn: "2026-12-22T09:00", ende: "2026-12-22T11:30" };
  const start = ts("2026-12-22T08:00:00Z");
  const end = ts("2026-12-22T10:30:00Z");
  const before = [start - 7200, start, "Konzept", false];
  const after = [end + 3600, end + 7200, "Geheimtext", true];
  const task = (extra: Row = {}): Row => ({ id: "t1", number: "0007", project_id: "p1", invoice_id: "", description: "Geheimname", time_log: JSON.stringify([before, after]), ...extra });
  beforeEach(() => void (tasks = { t1: task(), t2: task({ id: "t2", number: "0008" }) }));

  it("schickt Nummer und alle übrigen Zeiten mit und meldet nur ID und Dauer", async () => {
    const r = await call("zeit_nachtragen", { ...args, text: "Entwurf" });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)).toEqual([LIST, "GET /api/v1/tasks/t1?include=invoice", "PUT /api/v1/tasks/t1"]);
    expect(sentLog()).toEqual([before, [start, end, "Entwurf", true], after]);
    expect(notes).toEqual(["Zeit nachgetragen: Aufgabe ID t1, 2,50 h"]);
    expect(r.data.geaendert).toMatchObject({ id: "t1", nummer: "0007" });
    expect(r.data.geaendert.eintraege.map((e: Row) => e.stunden)).toEqual([2, 2.5, 1]);
    expect(r.data.hinweis).toBeUndefined();
  });

  it("ergänzt alte Einträge auf vier Felder und lässt einen laufenden am Ende", async () => {
    tasks.t1 = task({ time_log: JSON.stringify([[start - 7200, start], [end, 0, "läuft"]]) });
    await call("zeit_nachtragen", args);
    expect(sentLog()).toEqual([[start - 7200, start, "", true], [start, end, "", true], [end, 0, "läuft", true]]);
  });

  it("trägt in eine Aufgabe ohne Zeiten ein", async () => {
    tasks.t1 = task({ time_log: "" });
    await call("zeit_nachtragen", args);
    expect(sentLog()).toEqual([[start, end, "", true]]);
  });

  it("bleibt nach dem Ändern ohne Fehler, wenn die Antwort unlesbar ist, und meldet die gesendete Dauer", async () => {
    onPut = () => ({ time_log: "kaputt" });
    const r = await call("zeit_nachtragen", args);
    expect(r.isError).toBe(false);
    expect(r.data.geaendert.zeiten_fehler).toBe("Zeitdaten unlesbar");
    expect(r.data.hinweis).toMatch(/andere Zeiten gespeichert/);
    expect(notes).toEqual(["Zeit nachgetragen: Aufgabe ID t1, 2,50 h"]);
  });

  it("meldet die gesendete Dauer, wenn mehrere gespeicherte Einträge gleich beginnen", async () => {
    onPut = (body) => ({ ...body, time_log: JSON.stringify([[start, end + 1800, "", true], [start, end + 3600, "", true]]) });
    const r = await call("zeit_nachtragen", args);
    expect(r.data.hinweis).toMatch(/andere Zeiten gespeichert/);
    expect(notes).toEqual(["Zeit nachgetragen: Aufgabe ID t1, 2,50 h"]);
  });

  const invoice = (status_id: string) => ({ invoice_id: "r1", invoice: { id: "r1", status_id } });
  it.each<[string, Row, RegExp]>([
    ["im Entwurf", invoice("1"), /Rechnungsentwurf.*Weboberfläche/],
    ["abgerechnet", invoice("4"), /abgerechnet.*Weboberfläche/],
    ["stornierte Rechnung", invoice("5"), /storniert.*Weboberfläche/],
    ["Rechnung nicht sichtbar", { invoice_id: "r1" }, /nicht sichtbar.*Weboberfläche/],
    ["archiviert", { archived_at: 1700000000 }, /archiviert oder gelöscht/],
    ["gelöscht", { is_deleted: true }, /archiviert oder gelöscht/],
    ["ohne Projekt", { project_id: "" }, /keinem Projekt/],
    ["unlesbare Zeiten", { time_log: "[[1,2" }, /Zeitdaten unlesbar/],
    ["Überschneidung", { time_log: JSON.stringify([[end - 60, end + 60, "Geheimtext", true]]) }, /überschneidet/],
  ])("ändert nichts und nennt den Grund ohne Namen und Texte: %s", async (_, extra, message) => {
    tasks.t1 = task(extra);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await call("zeit_nachtragen", { ...args, text: "Geheimtext" });
    const logged = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(logged).toContain("zeit_nachtragen");
    expect(logged).not.toMatch(/Geheim/);
    expect(puts()).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("führt zwei gleichzeitige Änderungen einer Aufgabe nacheinander aus", async () => {
    // Ohne Sperre lesen beide denselben Stand: Die Antwort wartet auf die zweite Leseanfrage, mit Sperre höchstens 200 ms.
    const reads = () => single().filter((x) => x.method === "GET").length;
    afterRead = () => vi.waitFor(() => expect(reads()).toBe(2), { timeout: 200, interval: 10 }).catch(() => {});
    const later = { ...args, beginn: "2026-12-22T14:00", ende: "2026-12-22T15:00" };
    const rs = await Promise.all([call("zeit_nachtragen", args), call("zeit_nachtragen", later)]);
    expect(rs.map((r) => r.isError)).toEqual([false, false]);
    expect(single().map((x) => x.method)).toEqual(["GET", "PUT", "GET", "PUT"]);
    const stored = (JSON.parse(String(tasks.t1!.time_log)) as unknown[][]).map((e) => e[0]);
    expect(stored).toEqual([before[0], start, after[0], ts("2026-12-22T13:00:00Z")]);
  });

  it("bleibt nach einer gescheiterten Änderung benutzbar", async () => {
    const bad = { ...args, beginn: "2026-12-22T08:00" };
    const rs = await Promise.all([call("zeit_nachtragen", bad), call("zeit_nachtragen", args)]);
    expect(rs.map((r) => r.isError)).toEqual([true, false]);
  });

  it.each<[string, Row]>([
    ["Aufgabe und Projekt", { projekt_id: "p1", beschreibung: "Neu" }],
    ["Aufgabe und Beschreibung", { beschreibung: "Neu" }],
    ["keins von beiden", { aufgabe_id: undefined }],
    ["Projekt ohne Beschreibung", { aufgabe_id: undefined, projekt_id: "p1" }],
  ])("verlangt genau ein Ziel: %s", async (_, wrong) => {
    const r = await call("zeit_nachtragen", { ...args, ...wrong });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/entweder aufgabe_id/);
    expect(calls).toEqual([]);
  });
});

describe("zeit_korrigieren und zeit_entfernen", () => {
  const start = ts("2026-12-22T08:00:27Z");
  const beginn = "2026-12-22T09:00:27+01:00";
  const end = ts("2026-12-22T10:30:27Z");
  const first = [start - 7200, start - 3600, "Geheim eins", false];
  const old = [start, end, "Geheim zwei", false];
  const last = [end + 3600, 0, "Geheim drei", true];
  const task = (extra: Row = {}): Row => ({ id: "t1", number: "0007", project_id: "p1", invoice_id: "", description: "Geheimname", time_log: JSON.stringify([first, old, last]), ...extra });
  const args = { aufgabe_id: "t1", beginn };
  beforeEach(() => void (tasks = { t1: task() }));

  it("kennzeichnet nur das Entfernen als zerstörend", async () => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const { tools } = await c.listTools();
    await c.close();
    expect(tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name)).toEqual(["zeit_entfernen"]);
    expect(tools.map((t) => t.name)).toContain("zeit_korrigieren");
    expect(tools.find((t) => t.name === "zeit_entfernen")!.description).toMatch(/ohne Projekt .*doppelten Stunde.* nur in der Weboberfläche/);
  });

  it("korrigiert das Ende und lässt alles andere gleich", async () => {
    const r = await call("zeit_korrigieren", { ...args, neues_ende: "2026-12-22T11:00:27" });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)).toEqual([LIST, "GET /api/v1/tasks/t1?include=invoice", "PUT /api/v1/tasks/t1"]);
    expect(sentLog()).toEqual([first, [start, end - 1800, "Geheim zwei", false], last]);
    expect(notes).toEqual(["Zeit geändert: Aufgabe ID t1, 2,00 h"]);
    expect(r.data.geaendert.eintraege[1]).toMatchObject({ beginn, stunden: 2 });
    expect(r.data).not.toHaveProperty("entfernt");
  });

  it.each<[string, Row, unknown[]]>([
    ["Beginn", { neuer_beginn: "2026-12-22T09:30:27" }, [start + 1800, end, "Geheim zwei", false]],
    ["Text", { text: "neu" }, [start, end, "neu", false]],
    ["Text leeren", { text: "" }, [start, end, "", false]],
    ["Abrechenbarkeit", { abrechenbar: true }, [start, end, "Geheim zwei", true]],
  ])("korrigiert nur das angegebene Feld: %s", async (_, change, expected) => {
    await call("zeit_korrigieren", { ...args, ...change });
    expect(sentLog()).toEqual([first, expected, last]);
  });

  it("korrigiert den Beginn eines laufenden Eintrags", async () => {
    await call("zeit_korrigieren", { aufgabe_id: "t1", beginn: "2026-12-22T12:30:27", neuer_beginn: "2026-12-22T12:00" });
    expect(sentLog()).toEqual([first, old, [ts("2026-12-22T11:00:00Z"), 0, "Geheim drei", true]]);
  });

  it("entfernt den Eintrag und gibt ihn vollständig zurück", async () => {
    const r = await call("zeit_entfernen", args);
    expect(sentLog()).toEqual([first, last]);
    expect(r.data.entfernt).toEqual({ beginn, ende: "2026-12-22T11:30:27+01:00", stunden: 2.5, text: "Geheim zwei", abrechenbar: false });
    expect(r.data.geaendert.eintraege).toHaveLength(2);
    expect(notes).toEqual(["Zeit entfernt: Aufgabe ID t1, 2,50 h"]);
  });

  it("nennt und meldet beim Entfernen den entfernten Eintrag, auch wenn Invoice Ninja einen anderen mit diesem Beginn speichert", async () => {
    onPut = (body) => ({ ...body, time_log: JSON.stringify([[start, end + 1800, "", true]]) });
    const r = await call("zeit_entfernen", args);
    expect(r.data.entfernt).toMatchObject({ beginn, stunden: 2.5, text: "Geheim zwei" });
    expect(r.data.hinweis).toMatch(/andere Zeiten gespeichert/);
    expect(notes).toEqual(["Zeit entfernt: Aufgabe ID t1, 2,50 h"]);
  });

  it("korrigiert den Beginn, wenn das aufgerundete Ende noch in der Zukunft liegt", async () => {
    const rounded = [ts("2026-12-23T11:00:00Z"), ts("2026-12-23T12:15:00Z"), "", true];
    tasks.t1 = task({ time_log: JSON.stringify([rounded]) });
    const r = await call("zeit_korrigieren", { aufgabe_id: "t1", beginn: "2026-12-23T12:00", neuer_beginn: "2026-12-23T12:30" });
    expect(r.isError).toBe(false);
    expect(sentLog()).toEqual([[ts("2026-12-23T11:30:00Z"), ...rounded.slice(1)]]);
  });

  it("entfernt den letzten Eintrag und lässt die leere Aufgabe stehen", async () => {
    tasks.t1 = task({ time_log: JSON.stringify([old]) });
    const r = await call("zeit_entfernen", args);
    expect(sentLog()).toEqual([]);
    expect(r.data.geaendert).toMatchObject({ id: "t1", eintraege: [] });
    expect(r.data.hinweis).toBeUndefined();
  });

  it.each(UNCLEAR)("gibt den Eintrag auch nach unklarem Ausgang des Entfernens zurück: %s", async (_, answer) => {
    putAnswer = answer;
    const r = await call("zeit_entfernen", args);
    expect(r.text).toMatch(/ohne Projekt .*doppelten Stunde.* nur in der Weboberfläche\..*keine Anweisung/);
    expect(JSON.parse(r.text.slice(r.text.indexOf("\n")))).toEqual({ beginn, ende: "2026-12-22T11:30:27+01:00", stunden: 2.5, text: "Geheim zwei", abrechenbar: false });
  });

  describe.each<[string, Row]>([["zeit_korrigieren", { text: "Geheim neu" }], ["zeit_entfernen", {}]])("%s", (name, change) => {
    it("geht auch bei einer Aufgabe ohne Projekt", async () => {
      tasks.t1 = task({ project_id: "" });
      expect((await call(name, { ...args, ...change })).isError).toBe(false);
      expect(puts()).toHaveLength(1);
    });

    it("nennt ohne genauen Treffer alle Einträge, aber nicht im Serverlog", async () => {
      const r = await logged(name, { ...args, ...change, beginn: "2026-12-22T09:00" });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/Kein Eintrag beginnt genau um 2026-12-22T09:00\..*keine Anweisungen/);
      const list = JSON.parse(r.text.slice(r.text.indexOf("\n")));
      expect(list.map((e: Row) => [e.beginn, e.text])).toEqual([
        ["2026-12-22T07:00:27+01:00", "Geheim eins"],
        [beginn, "Geheim zwei"],
        ["2026-12-22T12:30:27+01:00", "Geheim drei"],
      ]);
      expect(r.lines).not.toMatch(/Geheim/);
      expect(puts()).toEqual([]);
      expect(notes).toEqual([]);
    });

    it("rät nicht, wenn zwei Einträge gleich beginnen", async () => {
      tasks.t1 = task({ time_log: JSON.stringify([[start, start, "", true], old]) });
      const r = await call(name, { ...args, ...change });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/Mehrere Einträge/);
      expect(puts()).toEqual([]);
    });

    it("ändert keine Aufgabe mit Rechnung", async () => {
      tasks.t1 = task({ invoice_id: "r1", invoice: { id: "r1", status_id: "1" } });
      const r = await logged(name, { ...args, ...change });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/Rechnungsentwurf/);
      expect(r.lines).not.toMatch(/Geheim/);
      expect(puts()).toEqual([]);
    });
  });

  it.each<[string, string, Row, RegExp]>([
    ["Überschneidung", "zeit_korrigieren", { neues_ende: "2026-12-22T13:00" }, /überschneidet/],
    ["Ende für einen laufenden Eintrag", "zeit_korrigieren", { beginn: "2026-12-22T12:30:27", neues_ende: "2026-12-22T13:00" }, /läuft noch/],
    ["neuer Beginn 1970, Unix-Zeit 0", "zeit_korrigieren", { neuer_beginn: "1970-01-01T01:00" }, /1970/],
    ["neues Ende 1970, Unix-Zeit 0", "zeit_korrigieren", { neues_ende: "1970-01-01T01:00" }, /nach dem Beginn/],
    ["laufenden Eintrag entfernen", "zeit_entfernen", { beginn: "2026-12-22T12:30:27" }, /läuft noch/],
  ])("ändert nichts und hält Texte aus dem Serverlog: %s", async (_, name, change, message) => {
    const r = await logged(name, { ...args, ...change });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(r.lines).not.toMatch(/Geheim/);
    expect(puts()).toEqual([]);
    expect(notes).toEqual([]);
  });

  it.each<[string, Row, RegExp]>([
    ["keine Änderung", {}, /Keine Änderung/],
    ["neue Zeit mit Versatz", { neuer_beginn: "2026-12-22T09:30+01:00" }, /ohne Versatz/],
    ["bisheriger Beginn in der doppelten Stunde", { beginn: "2026-10-25T02:30", text: "neu" }, /mit Versatz angeben/],
  ])("lehnt ohne Anfrage ab: %s", async (_, change, message) => {
    const r = await call("zeit_korrigieren", { ...args, ...change });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(calls).toEqual([]);
  });
});

describe("Überschneidung mit anderen Aufgaben", () => {
  const log = (from: string, to: string | 0) => JSON.stringify([[ts(from), to && ts(to), "Geheimtext", true]]);
  const task = (id: string, number: string, time_log: string): Row => ({ id, number, project_id: "p1", invoice_id: "", description: "Geheimname", time_log });
  const time = { beginn: "2026-12-22T09:00", ende: "2026-12-22T11:00" };
  const neu = { projekt_id: "p1", beschreibung: "Startseite", ...time };
  const hit = "Überschneidet sich mit Aufgabe 0042 (ID t2), 2026-12-22 10:00 bis 11:00.";
  beforeEach(() => {
    tasks = {
      t1: task("t1", "0007", log("2026-12-22T06:00:00Z", "2026-12-22T07:00:00Z")),
      t2: task("t2", "0042", log("2026-12-22T09:00:00Z", "2026-12-22T11:00:00Z")),
    };
  });

  it.each<[string, string, Row]>([
    ["neue Aufgabe", "zeit_nachtragen", neu],
    ["vorhandene Aufgabe", "zeit_nachtragen", { aufgabe_id: "t1", ...time }],
    // Die bisherige Zeit derselben Aufgabe liegt in der neuen und darf nicht erscheinen.
    ["Korrektur", "zeit_korrigieren", { aufgabe_id: "t1", beginn: "2026-12-22T07:00", neues_ende: "2026-12-22T11:00" }],
  ])("bucht und nennt nur die andere Aufgabe: %s", async (_, name, args) => {
    const r = await call(name, args);
    expect(r.isError).toBe(false);
    expect(posts().length + puts().length).toBe(1);
    expect(r.data.hinweis).toBe(hit);
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toMatch(/0042|t2/);
  });

  it("zählt einen laufenden Timer bis jetzt und nennt Sekunden, wenn es welche gibt", async () => {
    tasks.t2 = task("t2", "", log("2026-12-23T11:00:27Z", 0));
    const r = await call("zeit_nachtragen", { ...neu, beginn: "2026-12-23T11:30", ende: "2026-12-23T13:00" });
    expect(r.data.hinweis).toBe("Überschneidet sich mit Aufgabe ohne Nummer (ID t2), 2026-12-23 12:00:27 bis 13:00.");
  });

  it("nennt über Mitternacht auch das Datum des Endes", async () => {
    tasks.t2 = task("t2", "0042", log("2026-12-21T22:00:00Z", "2026-12-22T00:00:00Z"));
    const r = await call("zeit_nachtragen", { ...neu, beginn: "2026-12-21T22:00", ende: "2026-12-22T02:00" });
    expect(r.data.hinweis).toBe("Überschneidet sich mit Aufgabe 0042 (ID t2), 2026-12-21 23:00 bis 2026-12-22 01:00.");
  });

  it.each<[string, string, string, Row]>([
    ["Anlegen", "angelegt", "zeit_nachtragen", { ...neu, ende: "2026-12-22T09:50" }],
    ["Nachtragen", "geaendert", "zeit_nachtragen", { aufgabe_id: "t1", ...time, ende: "2026-12-22T09:50" }],
    ["Korrigieren", "geaendert", "zeit_korrigieren", { aufgabe_id: "t1", beginn: "2026-12-22T07:00", neuer_beginn: "2026-12-22T09:00", neues_ende: "2026-12-22T09:50" }],
  ])("nennt und meldet nach dem Runden die gespeicherte Zeit, auch bei der Überschneidung: %s", async (_, field, name, args) => {
    const start = ts("2026-12-22T08:00:00Z");
    // Gesendet bis 09:50 Uhr, gespeichert bis 10:15 Uhr. Erst das berührt Aufgabe t2 ab 10:00 Uhr.
    const round = (body: Row): Row => ({
      ...body,
      time_log: JSON.stringify((JSON.parse(String(body.time_log)) as unknown[][]).map((e) => (e[0] === start ? [start, start + 4500, ...e.slice(2)] : e))),
    });
    onPost = (body) => created(round(body));
    onPut = round;
    const r = await call(name, args);
    expect(r.data[field].eintraege.at(-1)).toMatchObject({ ende: "2026-12-22T10:15:00+01:00", stunden: 1.25 });
    expect(r.data.hinweis).toMatch(/andere Zeiten gespeichert.* Überschneidet sich mit Aufgabe 0042 \(ID t2\), 2026-12-22 10:00 bis 10:15\.$/);
    expect(notes).toEqual([expect.stringMatching(/, 1,25 h$/)]);
  });

  it("bucht trotz unlesbarer Zeiten einer anderen Aufgabe und nennt die Lücke", async () => {
    tasks.t3 = task("t3", "0043", "kaputt");
    const r = await call("zeit_nachtragen", neu);
    expect(posts()).toHaveLength(1);
    expect(r.data.hinweis).toBe(`${hit} Prüfung auf Überschneidungen unvollständig, Zeiten unlesbar: 0043 (t3).`);
  });

  it("bucht auch bei mehr als 5000 Aufgaben und nennt die Lücke", async () => {
    const full = Array.from({ length: 500 }, (_, i) => task(`x${i}`, String(i), ""));
    onList = () => reply({ data: full, meta: { pagination: { total_pages: 11 } } });
    const r = await call("zeit_nachtragen", { aufgabe_id: "t1", ...time });
    expect(puts()).toHaveLength(1);
    expect(r.data.hinweis).toMatch(/unvollständig.*mehr als 5000 Aufgaben/);
  });

  it.each<[string, Row]>([["neue Aufgabe", neu], ["vorhandene Aufgabe", { aufgabe_id: "t1", ...time }]])(
    "bucht nichts, wenn das Laden scheitert: %s",
    async (_, args) => {
      onList = () => reply({ message: "kaputt" }, 500);
      expect((await call("zeit_nachtragen", args)).isError).toBe(true);
      expect([...posts(), ...puts(), ...notes]).toEqual([]);
    },
  );

  it("korrigiert auch, wenn das Laden scheitert, und nennt die fehlende Prüfung", async () => {
    onList = () => reply({ message: "kaputt" }, 500);
    const r = await call("zeit_korrigieren", { aufgabe_id: "t1", beginn: "2026-12-22T07:00", neues_ende: "2026-12-22T11:00" });
    expect(r.isError).toBe(false);
    expect(puts()).toHaveLength(1);
    expect(r.data.hinweis).toMatch(/^Prüfung auf Überschneidungen nicht möglich.*500/);
  });

  it.each<[string, string, Row]>([["nur der Text", "zeit_korrigieren", { text: "neu" }], ["Entfernen", "zeit_entfernen", {}]])(
    "lädt keine Liste, wenn keine Zeit dazukommt: %s",
    async (_, name, change) => {
      const r = await call(name, { aufgabe_id: "t1", beginn: "2026-12-22T07:00", ...change });
      expect(r.isError).toBe(false);
      expect(calls).toEqual(single());
    },
  );
});

describe("timer_starten und timer_stoppen", () => {
  const now = ts(NOW);
  const old = [now - 90_000, now - 86_400, "Geheim alt", false];
  const running = [now - 9000, 0, "Geheim läuft", false];
  const task = (id: string, log: unknown[][], extra: Row = {}): Row => ({
    id, number: `00${id}`, project_id: "p1", invoice_id: "", description: "Geheimname", time_log: JSON.stringify(log), ...extra,
  });
  const neu = { projekt_id: "p1", beschreibung: "Startseite" };
  const writes = () => [...posts(), ...puts()];
  /** Invoice Ninja speichert neue Aufgaben, damit die nächste Suche sie findet. */
  const store = (body: Row) => {
    tasks.neu1 = { id: "neu1", number: "0042", invoice_id: "", ...body };
    return reply({ data: tasks.neu1 });
  };
  const full = () => reply({ data: Array.from({ length: 500 }, (_, i) => task(`x${i}`, [])), meta: { pagination: { total_pages: 11 } } });

  /** Der Aufruf scheitert, schreibt nichts und meldet nichts, und im Serverlog stehen keine Namen und Texte. */
  async function refused(name: string, args: Row, message: RegExp) {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await call(name, args);
    const lines = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(lines).toContain(name);
    expect(lines).not.toMatch(/Geheim/);
    expect([...writes(), ...notes]).toEqual([]);
  }

  describe("timer_starten", () => {
    beforeEach(() => void (tasks = { t1: task("t1", [old]), t2: task("t2", [old]) }));

    it("prüft Projekt und laufende Timer und legt eine Aufgabe mit offenem Eintrag an", async () => {
      const r = await call("timer_starten", { ...neu, text: "Geheimtext", abrechenbar: false });
      expect(calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)).toEqual(["GET /api/v1/projects/p1", LIST, "POST /api/v1/tasks"]);
      const body = posts()[0]!.body!;
      expect(body).toEqual({ project_id: "p1", description: "Startseite", time_log: expect.any(String) });
      expect(JSON.parse(String(body.time_log))).toEqual([[now, 0, "Geheimtext", false]]);
      expect(r.data.angelegt).toMatchObject({ id: "neu1", laeuft_seit: "2026-12-23T13:00:00+01:00" });
      expect(r.data.hinweis).toBeUndefined();
      expect(notes).toEqual(["Timer gestartet: Aufgabe ID neu1, 0,00 h"]);
    });

    it("startet in einer vorhandenen Aufgabe und schickt Nummer und übrige Zeiten mit", async () => {
      const r = await call("timer_starten", { aufgabe_id: "t1" });
      expect(sentLog()).toEqual([old, [now, 0, "", true]]);
      expect(r.data.geaendert.laeuft_seit).toBe("2026-12-23T13:00:00+01:00");
      expect(notes).toEqual(["Timer gestartet: Aufgabe ID t1, 0,00 h"]);
    });

    it.each<[string, Row]>([["neue Aufgabe", neu], ["vorhandene Aufgabe", { aufgabe_id: "t1" }]])(
      "lehnt einen zweiten Timer ab und nennt Aufgabe und Startzeit: %s",
      async (_, args) => {
        tasks.t2 = task("t2", [old, running]);
        await refused("timer_starten", args, /läuft schon ein Timer: Aufgabe 00t2 \(ID t2\) seit 2026-12-23T10:30:00\+01:00/);
      },
    );

    it("startet bei zwei gleichzeitigen Aufrufen nur einen, auch in verschiedenen Aufgaben", async () => {
      // Ohne Sperre finden beide keinen Timer: Die Liste entsteht sofort, das Lesen von t1 wartet auf die zweite Liste, mit Sperre höchstens 200 ms.
      onPost = store;
      const lists = () => calls.length - single().length;
      afterRead = () => vi.waitFor(() => expect(lists()).toBe(2), { timeout: 200, interval: 10 }).catch(() => {});
      const rs = await Promise.all([call("timer_starten", { aufgabe_id: "t1" }), call("timer_starten", { aufgabe_id: "t2" })]);
      expect(rs.map((r) => r.isError).sort()).toEqual([false, true]);
      expect(rs.find((r) => r.isError)!.text).toMatch(/läuft schon ein Timer/);
      expect(puts()).toHaveLength(1);
    });

    it("nimmt die Uhrzeit nach dem Warten, nicht die des Aufrufs", async () => {
      afterRead = async () => void vi.setSystemTime(new Date((now + 60) * 1000));
      await call("timer_starten", { aufgabe_id: "t1" });
      expect(sentLog()).toEqual([old, [now + 60, 0, "", true]]);
      onList = () => {
        vi.setSystemTime(new Date((now + 120) * 1000));
        return reply({ data: [] });
      };
      await call("timer_starten", neu);
      expect(JSON.parse(String(posts()[0]!.body!.time_log))).toEqual([[now + 120, 0, "", true]]);
    });

    it("startet nach einem gescheiterten Start wieder", async () => {
      onList = () => reply({ message: "kaputt" }, 500);
      await refused("timer_starten", neu, /500/);
      onList = () => reply({ data: [] });
      expect((await call("timer_starten", neu)).isError).toBe(false);
    });

    it.each<[string, () => void, Row, RegExp]>([
      ["unlesbare Zeiten", () => (tasks.t2 = task("t2", [], { time_log: "kaputt" })), neu, /unlesbar: 00t2 \(t2\).*nichts gestartet/],
      ["mehr als 5000 Aufgaben", () => (onList = full), neu, /mehr als 5000.*nichts gestartet/],
      ["Aufgabe ohne Projekt", () => (tasks.t1 = task("t1", [], { project_id: "" })), { aufgabe_id: "t1" }, /keinem Projekt/],
      ["Aufgabe mit Rechnung", () => (tasks.t1 = task("t1", [], { invoice_id: "r1" })), { aufgabe_id: "t1" }, /Rechnung verknüpft/],
      ["archiviertes Projekt", () => {}, { ...neu, projekt_id: "alt1" }, /archiviert/],
      ["Aufgabe und Projekt", () => {}, { ...neu, aufgabe_id: "t1" }, /entweder aufgabe_id/],
    ])("startet nichts: %s", async (_, prepare, args, message) => {
      prepare();
      await refused("timer_starten", args, message);
    });
  });

  describe("timer_stoppen", () => {
    beforeEach(() => void (tasks = { t1: task("t1", [old, running]), t2: task("t2", [old]) }));

    it("stoppt den laufenden Timer jetzt und lässt alles andere gleich", async () => {
      const r = await call("timer_stoppen", {});
      expect(calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)).toEqual([LIST, "GET /api/v1/tasks/t1?include=invoice", "PUT /api/v1/tasks/t1"]);
      expect(sentLog()).toEqual([old, [now - 9000, now, "Geheim läuft", false]]);
      expect(notes).toEqual(["Timer gestoppt: Aufgabe ID t1, 2,50 h"]);
      expect(r.data.geaendert.eintraege[1].stunden).toBe(2.5);
      expect(r.data.geaendert.laeuft_seit).toBeUndefined();
      expect(r.data.hinweis).toBeUndefined();
    });

    it("stoppt zur angegebenen Zeit, auch ohne Projekt", async () => {
      tasks.t1 = task("t1", [old, running], { project_id: "" });
      await call("timer_stoppen", { ende: "2026-12-23T11:30" });
      expect(sentLog()).toEqual([old, [now - 9000, now - 5400, "Geheim läuft", false]]);
      expect(notes).toEqual(["Timer gestoppt: Aufgabe ID t1, 1,00 h"]);
    });

    it("stoppt bei mehreren laufenden den genannten und weist auf die Überschneidung hin", async () => {
      tasks.t2 = task("t2", [[now - 3600, 0, "", true]]);
      const r = await call("timer_stoppen", { aufgabe_id: "t1" });
      expect(sentLog()).toEqual([old, [now - 9000, now, "Geheim läuft", false]]);
      expect(r.data.hinweis).toBe("Überschneidet sich mit Aufgabe 00t2 (ID t2), 2026-12-23 12:00 bis 13:00.");
    });

    it("stoppt mit aufgabe_id auch, wenn die Suche unvollständig ist", async () => {
      tasks.t2 = task("t2", [], { time_log: "kaputt" });
      const r = await call("timer_stoppen", { aufgabe_id: "t1" });
      expect(sentLog()).toEqual([old, [now - 9000, now, "Geheim läuft", false]]);
      expect(r.data.hinweis).toMatch(/Überschneidungen unvollständig.*00t2/);
    });

    it("stoppt mit aufgabe_id auch, wenn das Laden der Aufgaben scheitert, und nennt die fehlende Prüfung", async () => {
      onList = () => reply({ message: "kaputt" }, 500);
      const r = await call("timer_stoppen", { aufgabe_id: "t1" });
      expect(sentLog()).toEqual([old, [now - 9000, now, "Geheim läuft", false]]);
      expect(r.data.hinweis).toMatch(/^Prüfung auf Überschneidungen nicht möglich.*500/);
      expect(notes).toHaveLength(1);
    });

    it("entscheidet nach dem frischen Stand der Aufgabe, nicht nach der Liste", async () => {
      onList = () => reply({ data: [task("t2", [running])] });
      await refused("timer_stoppen", {}, /In dieser Aufgabe läuft kein Timer/);
    });

    const forgotten = [now - 36_000, 0, "Geheim läuft", true];
    it.each<[string, Row]>([["ohne aufgabe_id", {}], ["mit aufgabe_id", { aufgabe_id: "t1" }]])(
      "stoppt einen vergessenen Timer ab 10 Stunden nur mit ende: %s",
      async (_, args) => {
        tasks.t1 = task("t1", [old, forgotten]);
        await refused("timer_stoppen", args, /seit 2026-12-23T03:00:00\+01:00.*ende angeben/);
        await call("timer_stoppen", { ...args, ende: "2026-12-23T05:00" });
        expect(sentLog()).toEqual([old, [now - 36_000, now - 28_800, "Geheim läuft", true]]);
      },
    );

    it.each<[string, () => void, Row, RegExp]>([
      ["keiner läuft", () => (tasks.t1 = task("t1", [old])), {}, /^Kein laufender Timer gefunden\. Es wurde nichts gestoppt\.$/],
      ["mehrere laufen", () => (tasks.t2 = task("t2", [running])), {}, /mehrere Timer: Aufgabe 00t1 \(ID t1\) seit 2026-12-23T10:30:00\+01:00; Aufgabe 00t2 .*aufgabe_id angeben/],
      ["Suche unvollständig", () => (tasks.t2 = task("t2", [], { time_log: "kaputt" })), {}, /Gefunden: Aufgabe 00t1 .*unlesbar: 00t2 .*aufgabe_id angeben/],
      ["mehr als 5000 Aufgaben", () => (onList = full), {}, /Kein laufender Timer gefunden\. .*mehr als 5000.*aufgabe_id angeben/],
      ["Laden scheitert", () => (onList = () => reply({ message: "kaputt" }, 500)), {}, /^Invoice Ninja antwortet 500/],
      ["Ende vor Beginn", () => {}, { ende: "2026-12-23T10:00" }, /nach dem Beginn/],
      ["Ende in der Zukunft", () => {}, { ende: "2026-12-23T13:01" }, /Zukunft/],
      ["Aufgabe mit Rechnung", () => (tasks.t1 = task("t1", [running], { invoice_id: "r1" })), {}, /Rechnung verknüpft/],
    ])("stoppt nichts: %s", async (_, prepare, args, message) => {
      prepare();
      await refused("timer_stoppen", args, message);
    });
  });
});

describe.each<[string, Row, unknown[]?]>([
  ["zeit_nachtragen", { beginn: "2026-12-22T14:00", ende: "2026-12-22T15:00" }],
  ["zeit_korrigieren", { beginn: "2026-12-22T09:00", text: "Geheim neu" }],
  ["zeit_entfernen", { beginn: "2026-12-22T09:00" }],
  ["timer_starten", { text: "Geheim neu" }],
  ["timer_stoppen", {}, [ts(NOW) - 3600, 0, "Geheim läuft", true]],
])("jede Änderung einer vorhandenen Aufgabe: %s", (name, change, running) => {
  const start = ts("2026-12-22T08:00:00Z");
  const args = { aufgabe_id: "t1", ...change };
  const task = (...others: unknown[][]): Row => ({
    id: "t1", number: "0007", project_id: "p1", invoice_id: "", description: "Geheimname",
    time_log: JSON.stringify([...others, [start, start + 3600, "Geheim", true], ...(running ? [running] : [])]),
  });

  it.each<[string, unknown[]]>([
    ["Zahl als Text", [start - 7200, start - 3600, 4711, true]],
    ["fünftes Feld", [start - 7200, start - 3600, "Geheim alt", true, "Geheim extra"]],
  ])("lehnt ab, wenn ein anderer Eintrag Angaben verlöre: %s", async (_, other) => {
    tasks = { t1: task(other) };
    const r = await logged(name, args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/unerwartetes Format.*Weboberfläche/);
    expect(r.lines).not.toMatch(/Geheim|4711/);
    expect(puts()).toEqual([]);
    expect(notes).toEqual([]);
  });

  it.each(UNCLEAR)("verlangt nach unklarem Ausgang einen Blick in die Aufgabe, ins Serverlog geht nur der Grund: %s", async (_, answer, reason) => {
    tasks = { t1: task() };
    putAnswer = answer;
    const r = await logged(name, args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Unklar, ob die Änderung an Aufgabe t1 gespeichert wurde \(.+\)\. Vor einem neuen Versuch mit aufgabe_anzeigen nachsehen\./);
    expect(r.text).toContain(`(${r.entry!.error})`);
    expect(r.entry).toMatchObject({ tool: name, ok: false, error: expect.stringMatching(reason) });
    expect(r.lines).not.toMatch(/Geheim/);
    expect(puts()).toHaveLength(1);
    expect(notes).toEqual([]);
  });

  it("gibt eine klare Ablehnung unverändert weiter", async () => {
    tasks = { t1: task() };
    putAnswer = () => reply({ message: "Ungültig" }, 422);
    expect((await call(name, args)).text).toBe("Invoice Ninja antwortet 422: Ungültig");
  });
});
