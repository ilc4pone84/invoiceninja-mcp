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

let calls: Array<{ method: string; url: URL; body?: Row }> = [];
let notes: string[] = [];
let onPost: (body: Row) => Response = created;

const fakeNinja = (async (u: string, init: RequestInit) => {
  const url = new URL(u);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url, body });
  const path = url.pathname.replace("/api/v1", "");
  const project = projects[path.match(/^\/projects\/(\w+)$/)?.[1] ?? ""];
  if (method === "GET" && project) return reply({ data: project });
  if (method === "POST" && path === "/tasks") return onPost(body);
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
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => void vi.useRealTimers());

async function call(name: string, args: Row) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const r = await c.callTool({ name, arguments: args });
  await c.close();
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  return { isError: Boolean(r.isError), text, data: r.isError ? undefined : JSON.parse(text.slice(text.indexOf("\n"))) };
}

const posts = () => calls.filter((x) => x.method === "POST");

describe("zeit_nachtragen in einer neuen Aufgabe", () => {
  const args = { projekt_id: "p1", beschreibung: "Startseite", beginn: "2026-12-22T09:00", ende: "2026-12-22T11:30" };
  const start = ts("2026-12-22T08:00:00Z");
  const end = ts("2026-12-22T10:30:00Z");

  it("prüft das Projekt, legt die Aufgabe an und meldet sie ohne Namen und Texte", async () => {
    const r = await call("zeit_nachtragen", { ...args, text: "Entwurf" });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)).toEqual(["GET /api/v1/projects/p1", "POST /api/v1/tasks"]);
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

  it("zeigt die gespeicherten Zeiten, wenn Invoice Ninja rundet", async () => {
    onPost = (body) => created({ ...body, time_log: JSON.stringify([[start, end + 1800, "", true]]) });
    expect((await call("zeit_nachtragen", args)).data.angelegt.eintraege[0].stunden).toBe(3);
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

  it.each<[string, () => Response]>([
    ["Timeout", () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }],
    ["Fehler 502", () => reply({ message: "Bad Gateway" }, 502)],
    ["Antwort ohne JSON", () => new Response("<html>", { status: 200 })],
  ])("verlangt nach unklarem Ausgang einen Blick in die Aufgaben: %s", async (_, answer) => {
    onPost = answer;
    const r = await call("zeit_nachtragen", args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Unklar, ob die Aufgabe angelegt wurde.*aufgaben_auflisten/);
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
