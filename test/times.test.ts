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
};

let calls: Array<{ method: string; url: URL }> = [];
let notes: string[] = [];

const fakeNinja = (async (u: string, init: RequestInit) => {
  const url = new URL(u);
  calls.push({ method: init.method ?? "GET", url });
  const path = url.pathname.replace("/api/v1", "");
  const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
  const m = path.match(/^\/tasks\/(\w+)$/);
  if (m && tasks[m[1]!]) return ok({ data: tasks[m[1]!] });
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
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  // Kein Werkzeug dieser Datei schreibt.
  expect(calls.every((x) => x.method === "GET")).toBe(true);
  expect(notes).toEqual([]);
});

async function call(name: string, args: Row) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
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
});
