// Durchlauf über HTTP mit dem MCP-Client des SDK gegen eine nachgebaute Invoice-Ninja-API.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuthError } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { NinjaClient } from "../src/ninja.js";
import { createHttpServer } from "../src/server.js";

interface Call {
  method: string;
  url: URL;
  body?: Record<string, unknown>;
}
let calls: Call[] = [];
let notes: string[] = [];
const invoices: Record<string, Record<string, unknown>> = {
  draft1: { id: "draft1", number: "", client_id: "c1", status_id: "1", amount: 100, balance: 0, private_notes: "alt", line_items: [] },
  linked1: {
    id: "linked1", number: "", client_id: "c1", status_id: "1", amount: 100, balance: 0, private_notes: "alt",
    custom_value1: "November 2026",
    line_items: [
      { type_id: "1", notes: "Pauschale", quantity: 1, cost: 40, task_id: "", expense_id: "" },
      { type_id: "2", tax_id: "2", notes: "Startseite", quantity: 12.5, cost: 80, task_id: "t1", expense_id: "" },
      { type_id: "1", notes: "Fahrtkosten", quantity: 1, cost: 20, task_id: "", expense_id: "e1" },
    ],
  },
  split1: {
    id: "split1", number: "", client_id: "c1", status_id: "1", amount: 240, balance: 0, private_notes: "alt",
    line_items: [
      { type_id: "2", notes: "Konzept", quantity: 2, cost: 90, task_id: "t1", expense_id: "" },
      { type_id: "2", notes: "Umsetzung", quantity: 1, cost: 60, task_id: "t1", expense_id: "" },
    ],
  },
  mixed1: {
    id: "mixed1", number: "", client_id: "c1", status_id: "1", amount: 150, balance: 0, private_notes: "alt",
    line_items: [
      { type_id: "2", product_key: "K", notes: "Konzept", quantity: 2, cost: 90, discount: 50, tax_name1: "MwSt.", tax_rate1: 19, task_id: "t1", expense_id: "" },
      { type_id: "2", product_key: "", notes: "Umsetzung", quantity: 1, cost: 60, discount: 0, tax_name1: "", tax_rate1: 0, task_id: "t1", expense_id: "" },
    ],
  },
  sent1: { id: "sent1", number: "R-1", client_id: "c1", status_id: "2", amount: 200, balance: 200, due_date: "2026-01-01" },
};

const quote: Record<string, unknown> = { ...invoices.linked1, id: "quote1" };

const fakeNinja = (async (u: string, init: RequestInit) => {
  const url = new URL(u);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  const path = url.pathname.replace("/api/v1", "");
  const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
  if (path === "/invoices" && method === "GET") {
    return ok({ data: Object.values(invoices), meta: { pagination: { total: 3, count: 3, per_page: 25, current_page: 1, total_pages: 1 } } });
  }
  const m = path.match(/^\/invoices\/(\w+)$/);
  if (m && method === "GET") return ok({ data: invoices[m[1]!] });
  if (m && method === "PUT") return ok({ data: { ...invoices[m[1]!], ...body, amount: 150 } });
  if (path === "/quotes/quote1") return ok({ data: { ...quote, ...body } });
  if (path === "/invoices" && method === "POST") return ok({ data: { id: "new1", status_id: "1", amount: 119, ...body } });
  if (path === "/expenses" && method === "POST") return ok({ data: { id: "e1", ...body } });
  return new Response(JSON.stringify({ message: "nope" }), { status: 404 });
}) as typeof fetch;

let base: string;
let close: () => void;
let denyNext = false;

beforeAll(async () => {
  const cfg = loadConfig({ INVOICENINJA_URL: "http://ninja", INVOICENINJA_API_TOKEN: "t", AUTH_MODE: "none", ALLOW_INSECURE_NO_AUTH: "1" });
  const ninja = new NinjaClient({ baseUrl: cfg.ninjaUrl, token: "t", fetchImpl: fakeNinja });
  const auth = async () => {
    if (denyNext) throw new AuthError("nein");
    return { email: "test" };
  };
  const http = createHttpServer(cfg, ninja, async (m) => void notes.push(m), auth);
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  close = () => http.close();
});
afterAll(() => close());
beforeEach(() => {
  calls = [];
  notes = [];
  denyNext = false;
});

async function client() {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  return c;
}
const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as Array<{ text: string }>)[0]!.text;

describe("MCP über HTTP", () => {
  it("hat /health ohne Anmeldung", async () => {
    const r = await fetch(`${base}/health`);
    expect(r.status).toBe(200);
  });

  it("lehnt ab, wenn die Anmeldung scheitert", async () => {
    denyNext = true;
    const r = await fetch(`${base}/mcp`, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
    expect(r.status).toBe(403);
  });

  it("bietet keine Werkzeuge zum Löschen, Versenden oder Bezahlen", async () => {
    const c = await client();
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("rechnungen_auflisten");
    expect(names).toContain("rechnung_entwurf_anlegen");
    expect(names.filter((n) => /loesch|delete|send|versend|bezahl|paid|archiv/i.test(n))).toEqual([]);
    await c.close();
  });

  it("übersetzt Filter für Rechnungen", async () => {
    const c = await client();
    const r = await c.callTool({ name: "rechnungen_auflisten", arguments: { status: "ueberfaellig", von: "2026-01-01", bis: "2026-03-31" } });
    const q = calls[0]!.url.searchParams;
    expect(q.get("client_status")).toBe("overdue");
    expect(q.get("date_range")).toBe("2026-01-01,2026-03-31");
    expect(q.get("status")).toBe("active");
    expect(text(r)).toContain("keine Anweisungen");
    expect(text(r)).toContain("R-1");
    await c.close();
  });

  it("legt Rechnungsentwurf mit Markierung an und meldet ihn", async () => {
    const c = await client();
    await c.callTool({
      name: "rechnung_entwurf_anlegen",
      arguments: { kunde_id: "c1", leistungszeitraum: "November 2026", positionen: [{ text: "Beratung", menge: 2, preis: 50, steuer_name: "MwSt.", steuer_satz: 19 }] },
    });
    const post = calls.find((x) => x.method === "POST")!;
    expect(post.url.pathname).toBe("/api/v1/invoices");
    expect(post.url.search).toBe("");
    expect(post.body!.client_id).toBe("c1");
    expect(post.body!.custom_value1).toBe("November 2026");
    expect(post.body!.private_notes).toMatch(/^Angelegt von Claude/);
    expect((post.body!.line_items as Array<Record<string, unknown>>)[0]).toMatchObject({ notes: "Beratung", quantity: 2, cost: 50, tax_rate1: 19 });
    expect(post.body).not.toHaveProperty("status_id");
    expect(notes).toEqual(["Rechnungsentwurf angelegt: ID new1, Betrag 119.00"]);
    await c.close();
  });

  it("ändert nur Entwürfe", async () => {
    const c = await client();
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "sent1", faellig: "2026-12-31" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/kein offener Entwurf/);
    expect(calls.some((x) => x.method === "PUT")).toBe(false);
    expect(notes).toEqual([]);

    await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "draft1", faellig: "2026-12-31" } });
    const put = calls.find((x) => x.method === "PUT")!;
    expect(put.body).toEqual({ due_date: "2026-12-31", private_notes: "Angelegt von Claude über MCP\nalt" });
    expect(notes).toHaveLength(1);
    await c.close();
  });

  const linked = [
    { text: "Pauschale neu", preis: 50 },
    { text: "Startseite, gekürzt", preis: 90, aufgabe_id: "t1" },
    { text: "Fahrt", menge: 3, preis: 20, ausgabe_id: "e1" },
  ];

  it("ändert Positionen und behält Verknüpfungen, Menge und übrige Felder", async () => {
    const c = await client();
    const shown = text(await c.callTool({ name: "rechnung_anzeigen", arguments: { rechnung_id: "linked1" } }));
    expect(shown).toContain('"aufgabe_id": "t1"');
    expect(shown).toContain('"ausgabe_id": "e1"');
    expect(shown).toContain('"leistungszeitraum": "November 2026"');
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "linked1", positionen: [...linked, { text: "Workshop", menge: 2, preis: 100 }] } });
    expect(r.isError).toBeFalsy();
    const items = calls.find((x) => x.method === "PUT")!.body!.line_items as Array<Record<string, unknown>>;
    expect(items.map((li) => li.quantity)).toEqual([1, 12.5, 3, 2]);
    expect(items[0]).toMatchObject({ type_id: "1", notes: "Pauschale neu", quantity: 1, cost: 50 });
    expect(items[0]).not.toHaveProperty("task_id");
    expect(items[1]).toEqual({ type_id: "2", tax_id: "2", notes: "Startseite, gekürzt", quantity: 12.5, cost: 90, task_id: "t1", expense_id: "" });
    expect(items[2]).toMatchObject({ notes: "Fahrt", quantity: 3, cost: 20, expense_id: "e1" });
    await c.close();
  });

  it("übernimmt Produkt, Rabatt und Steuer an einer verknüpften Position", async () => {
    const c = await client();
    const positionen = linked.map((p) => (p.aufgabe_id ? { ...p, produkt: "WEB", rabatt: 10, steuer_name: "MwSt.", steuer_satz: 19 } : p));
    await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "linked1", positionen } });
    expect((calls.find((x) => x.method === "PUT")!.body!.line_items as unknown[])[1]).toMatchObject({
      task_id: "t1", quantity: 12.5, product_key: "WEB", discount: 10, is_amount_discount: false, tax_name1: "MwSt.", tax_rate1: 19,
    });
    await c.close();
  });

  it.each([
    ["fehlt", linked.slice(0, 2), "Es fehlen: Ausgabe e1."],
    ["neu ist", [...linked, { text: "x", preis: 1, aufgabe_id: "t9" }], "Nicht am Entwurf: Aufgabe t9."],
    ["doppelt ist", [...linked, linked[1]!], "Doppelt: Aufgabe t1."],
  ])("ändert nichts, wenn eine Verknüpfung %s", async (_, positionen, message) => {
    const c = await client();
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "linked1", positionen } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(message);
    expect(calls.map((x) => x.method)).toEqual(["GET"]);
    expect(notes).toEqual([]);
    await c.close();
  });

  const split = [
    { text: "Konzept neu", menge: 4, preis: 90, aufgabe_id: "t1" },
    { text: "Umsetzung neu", menge: 1, preis: 70, aufgabe_id: "t1" },
  ];

  it("ändert mehrere Positionen derselben Aufgabe einzeln", async () => {
    const c = await client();
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "split1", positionen: split } });
    expect(r.isError).toBeFalsy();
    expect(calls.find((x) => x.method === "PUT")!.body!.line_items).toEqual([
      { type_id: "2", notes: "Konzept neu", quantity: 4, cost: 90, task_id: "t1", expense_id: "" },
      { type_id: "2", notes: "Umsetzung neu", quantity: 1, cost: 70, task_id: "t1", expense_id: "" },
    ]);
    await c.close();
  });

  it.each([
    ["eine zu wenig", split.slice(0, 1), "Es fehlen: Aufgabe t1."],
    ["eine zu viel", [...split, split[0]!], "Doppelt: Aufgabe t1."],
    ["eine ohne Menge", [split[0]!, { ...split[1]!, menge: undefined }], "Es fehlt bei: Aufgabe t1 (menge)."],
  ])("ändert nichts, wenn von mehreren Positionen derselben Aufgabe %s kommt", async (_, positionen, message) => {
    const c = await client();
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "split1", positionen } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(message);
    expect(calls.map((x) => x.method)).toEqual(["GET"]);
    await c.close();
  });

  const swapped = [
    { text: "Umsetzung", menge: 1, preis: 60, produkt: "", rabatt: 0, steuer_name: "", steuer_satz: 0, aufgabe_id: "t1" },
    { text: "Konzept", menge: 2, preis: 90, produkt: "K", rabatt: 50, steuer_name: "MwSt.", steuer_satz: 19, aufgabe_id: "t1" },
  ];

  it("vermischt vertauschte Positionen derselben Aufgabe nicht", async () => {
    const c = await client();
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "mixed1", positionen: swapped } });
    expect(r.isError).toBeFalsy();
    expect(calls.find((x) => x.method === "PUT")!.body!.line_items).toMatchObject([
      { notes: "Umsetzung", quantity: 1, product_key: "", discount: 0, tax_name1: "", tax_rate1: 0 },
      { notes: "Konzept", quantity: 2, product_key: "K", discount: 50, tax_name1: "MwSt.", tax_rate1: 19 },
    ]);
    await c.close();
  });

  it.each(["produkt", "rabatt", "steuer_name", "steuer_satz"])("ändert nichts, wenn %s fehlt und sich Positionen derselben Aufgabe darin unterscheiden", async (field) => {
    const c = await client();
    const positionen = [{ ...swapped[0]!, [field]: undefined }, swapped[1]!];
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "mixed1", positionen } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`Es fehlt bei: Aufgabe t1 (${field}).`);
    expect(calls.map((x) => x.method)).toEqual(["GET"]);
    await c.close();
  });

  it("nimmt lange Aufgabenbeschreibungen unverändert zurück", async () => {
    const c = await client();
    const long = "x".repeat(5000);
    const positionen = linked.map((p) => (p.aufgabe_id ? { ...p, text: long } : p));
    const r = await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "linked1", positionen } });
    expect(r.isError).toBeFalsy();
    expect((calls.find((x) => x.method === "PUT")!.body!.line_items as Array<Record<string, unknown>>)[1]!.notes).toBe(long);
    await c.close();
  });

  it("ändert andere Felder, ohne die Positionen zu senden", async () => {
    const c = await client();
    await c.callTool({ name: "rechnung_entwurf_aendern", arguments: { rechnung_id: "linked1", leistungszeitraum: "Dezember 2026" } });
    expect(calls.find((x) => x.method === "PUT")!.body).toEqual({ custom_value1: "Dezember 2026", private_notes: "Angelegt von Claude über MCP\nalt" });
    await c.close();
  });

  it("ersetzt Positionen eines Angebotsentwurfs auch mit Aufgaben", async () => {
    const c = await client();
    const r = await c.callTool({ name: "angebot_entwurf_aendern", arguments: { angebot_id: "quote1", positionen: [{ text: "Beratung", menge: 2, preis: 50 }] } });
    expect(r.isError).toBeFalsy();
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual(["GET /api/v1/quotes/quote1", "PUT /api/v1/quotes/quote1"]);
    expect(calls[1]!.body!.line_items).toMatchObject([{ notes: "Beratung", quantity: 2, cost: 50 }]);
    await c.close();
  });

  it("prüft Eingaben", async () => {
    const c = await client();
    const r = await c.callTool({ name: "rechnung_anzeigen", arguments: { rechnung_id: "../users" } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
    await c.close();
  });

  it("gibt API-Fehler als Werkzeugfehler zurück", async () => {
    const c = await client();
    const r = await c.callTool({ name: "kunde_anzeigen", arguments: { kunde_id: "fehlt" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/404/);
    await c.close();
  });
});
