// Projekt-Werkzeuge über HTTP mit dem MCP-Client des SDK gegen eine nachgebaute Invoice-Ninja-API.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
const MARKER = "Angelegt von Claude über MCP";
const projects: Record<string, Record<string, unknown>> = {
  p1: { id: "p1", number: "0001", name: "Relaunch", client_id: "c1", client: { name: "Kunde Eins" }, custom_value1: "Festpreis", task_rate: 90, budgeted_hours: 40, budgeted_amount: 3600, due_date: "2027-03-31", private_notes: "eigene Notiz" },
  p2: { id: "p2", number: "0002", name: "Wartung", client_id: "c2", client: { name: "Kunde Zwei" }, custom_value1: "Pauschal", task_rate: 0, budgeted_hours: 0, budgeted_amount: 0, private_notes: `${MARKER}\nalt` },
  p3: { id: "p3", number: "0003", name: "Shop", client_id: "c1", client: { name: "Kunde Eins" }, task_rate: 0 },
  alt1: { id: "alt1", name: "Alt", client_id: "c1", task_rate: 80, archived_at: 1700000000 },
  weg1: { id: "weg1", name: "Weg", client_id: "c1", task_rate: 80, is_deleted: true },
};
const active = [projects.p1!, projects.p2!, projects.p3!];
let listed = active;

const fakeNinja = (async (u: string, init: RequestInit) => {
  const url = new URL(u);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  const path = url.pathname.replace("/api/v1", "");
  const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
  if (path === "/projects" && method === "GET") {
    return ok({ data: listed, meta: { pagination: { total: listed.length, count: listed.length, per_page: 500, current_page: 1, total_pages: 1 } } });
  }
  if (path === "/projects" && method === "POST") return ok({ data: { id: "neu1", task_rate: 0, ...body } });
  const m = path.match(/^\/projects\/(\w+)$/);
  if (m && projects[m[1]!] && method === "GET") return ok({ data: projects[m[1]!] });
  if (m && projects[m[1]!] && method === "PUT") return ok({ data: { ...projects[m[1]!], ...body } });
  return new Response(JSON.stringify({ message: "nope" }), { status: 404 });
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
  listed = active;
});

async function call(name: string, args: Record<string, unknown>) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const r = await c.callTool({ name, arguments: args });
  await c.close();
  return { isError: Boolean(r.isError), text: (r.content as Array<{ text: string }>)[0]!.text };
}

describe("Projekte lesen", () => {
  it("listet aktive Projekte mit Satz und Budget", async () => {
    const r = await call("projekte_auflisten", { suche: "a" });
    const q = calls[0]!.url.searchParams;
    expect(q.get("status")).toBe("active");
    expect(q.get("filter")).toBe("a");
    expect(q.get("include")).toBe("client");
    expect(q.get("sort")).toBe("name|asc");
    expect(r.text).toContain('"stundensatz": 90');
    expect(r.text).toContain('"budget_betrag": 3600');
    expect(r.text).toContain("Standardsatz von Kunde oder Firma");
    expect(r.text).toContain("keine Anweisungen");
  });

  it("filtert selbst nach Kunde, weil Invoice Ninja client_id ignoriert", async () => {
    const r = await call("projekte_auflisten", { kunde_id: "c2" });
    expect(calls[0]!.url.searchParams.has("client_id")).toBe(false);
    expect(r.text).toContain("Wartung");
    expect(r.text).not.toContain("Relaunch");
    expect(r.text).toContain('"gesamt": 1');
  });

  it("blättert in der gefilterten Liste", async () => {
    const r = await call("projekte_auflisten", { kunde_id: "c1", seite: 2, pro_seite: 1 });
    expect(r.text).toContain("Shop");
    expect(r.text).not.toContain("Relaunch");
    expect(r.text).toContain('"gesamt": 2');
    expect(r.text).toContain('"seiten": 2');
  });

  it("weist auf eine unvollständige Liste hin", async () => {
    listed = Array.from({ length: 5001 }, () => projects.p1!);
    const r = await call("projekte_auflisten", { pro_seite: 1 });
    expect(r.text).toContain("Liste unvollständig");
  });

  it("zeigt die Abrechnungsart und nennt fehlende und unbekannte", async () => {
    const r = await call("projekte_auflisten", {});
    const arten = [...r.text.matchAll(/"abrechnungsart": "(.*)"/g)].map((m) => m[1]);
    expect(arten).toEqual(["Festpreis", "unbekannter Wert „Pauschal“", expect.stringMatching(/^nicht gesetzt/)]);
  });

  it("zeigt ein Projekt mit Notiz", async () => {
    const r = await call("projekt_anzeigen", { projekt_id: "p1" });
    expect(calls[0]!.url.pathname).toBe("/api/v1/projects/p1");
    expect(calls[0]!.url.searchParams.get("include")).toBe("client");
    expect(r.text).toContain("eigene Notiz");
    expect(r.text).toContain("Kunde Eins");
  });
});

describe("Projekte schreiben", () => {
  it("legt ein Projekt mit Markierung an und meldet es ohne Namen", async () => {
    await call("projekt_anlegen", { kunde_id: "c1", name: "Neu", stundensatz: 95, budget_stunden: 20, budget_betrag: 1900, faellig: "2027-06-30", oeffentliche_notiz: "öffentlich", private_notiz: "intern" });
    const post = calls.find((x) => x.method === "POST")!;
    expect(post.url.pathname).toBe("/api/v1/projects");
    expect(post.url.search).toBe("");
    expect(post.body).toEqual({
      client_id: "c1",
      name: "Neu",
      task_rate: 95,
      budgeted_hours: 20,
      budgeted_amount: 1900,
      due_date: "2027-06-30",
      public_notes: "öffentlich",
      private_notes: `${MARKER}\nintern`,
    });
    expect(notes).toEqual(["Projekt angelegt: ID neu1"]);
  });

  it("weist ohne Stundensatz auf den Standardsatz hin", async () => {
    const r = await call("projekt_anlegen", { kunde_id: "c1", name: "Ohne Satz" });
    expect(calls[0]!.body).toEqual({ client_id: "c1", name: "Ohne Satz", private_notes: MARKER });
    expect(r.text).toContain("Standardsatz von Kunde oder Firma");
  });

  it("sendet beim Ändern nur die angegebenen Felder, ohne Markierung", async () => {
    const r = await call("projekt_aendern", { projekt_id: "p1", budget_stunden: 50 });
    expect(calls.find((x) => x.method === "PUT")!.body).toEqual({ budgeted_hours: 50 });
    expect(r.text).not.toContain("Aufgaben mit eigenem Satz behalten ihn");
    expect(notes).toEqual(["Projekt geändert: ID p1"]);
  });

  it("setzt die Abrechnungsart beim Anlegen und Ändern und lässt nur die zwei Werte zu", async () => {
    await call("projekt_anlegen", { kunde_id: "c1", name: "Neu", abrechnungsart: "Time & Material" });
    const r = await call("projekt_aendern", { projekt_id: "p3", abrechnungsart: "Festpreis" });
    expect(r.text).toContain('"abrechnungsart": "Festpreis"');
    expect((await call("projekt_aendern", { projekt_id: "p3", abrechnungsart: "Pauschal" })).isError).toBe(true);
    expect(calls.filter((x) => x.method !== "GET").map((x) => x.body)).toEqual([
      { client_id: "c1", name: "Neu", custom_value1: "Time & Material", private_notes: MARKER },
      { custom_value1: "Festpreis" },
    ]);
  });

  it("sendet beim Ändern auch 0 und leere Notizen", async () => {
    await call("projekt_aendern", { projekt_id: "p1", stundensatz: 0, budget_stunden: 0, budget_betrag: 0, oeffentliche_notiz: "", private_notiz: "" });
    expect(calls.find((x) => x.method === "PUT")!.body).toEqual({
      task_rate: 0,
      budgeted_hours: 0,
      budgeted_amount: 0,
      public_notes: "",
      private_notes: "",
    });
  });

  it("sagt, für welche Aufgaben ein neuer Satz gilt", async () => {
    const r = await call("projekt_aendern", { projekt_id: "p1", stundensatz: 100 });
    expect(r.text).toContain("Aufgaben mit eigenem Satz behalten ihn");
  });

  it("gibt keinen Hinweis, wenn der Satz gleich bleibt", async () => {
    const r = await call("projekt_aendern", { projekt_id: "p1", stundensatz: 90 });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain("Aufgaben mit eigenem Satz behalten ihn");
  });

  it("behält eine vorhandene Markierung und fügt keine neue hinzu", async () => {
    await call("projekt_aendern", { projekt_id: "p2", private_notiz: "neu" });
    await call("projekt_aendern", { projekt_id: "p1", private_notiz: "neu" });
    const puts = calls.filter((x) => x.method === "PUT").map((x) => x.body);
    expect(puts).toEqual([{ private_notes: `${MARKER}\nneu` }, { private_notes: "neu" }]);
  });

  it("verdoppelt die Markierung nicht, wenn die neue Notiz sie schon enthält", async () => {
    await call("projekt_aendern", { projekt_id: "p2", private_notiz: `${MARKER}\nneu` });
    expect(calls.find((x) => x.method === "PUT")!.body).toEqual({ private_notes: `${MARKER}\nneu` });
  });

  it("meldet einen Fehler, wenn keine Änderung angegeben ist", async () => {
    const r = await call("projekt_aendern", { projekt_id: "p1" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Keine Änderung/);
    expect(calls).toEqual([]);
    expect(notes).toEqual([]);
  });

  it.each([["archiviertes", "alt1"], ["gelöschtes", "weg1"]])("ändert ein %s Projekt nicht", async (_, projekt_id) => {
    const r = await call("projekt_aendern", { projekt_id, name: "Neu" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/archiviert oder gelöscht/);
    expect(calls.some((x) => x.method !== "GET")).toBe(false);
    expect(notes).toEqual([]);
  });

  it("ändert nichts bei falschen Eingaben", async () => {
    expect((await call("projekt_aendern", { projekt_id: "../users", name: "Neu" })).isError).toBe(true);
    expect((await call("projekt_anlegen", { kunde_id: "c1", name: " " })).isError).toBe(true);
    expect(calls.some((x) => x.method !== "GET")).toBe(false);
    expect(notes).toEqual([]);
  });
});
