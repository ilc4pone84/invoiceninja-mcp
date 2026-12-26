import { describe, expect, it } from "vitest";
import { parseLog, seconds, standOf, toLocal } from "../src/timelog.js";

const BERLIN = "Europe/Berlin";
const ts = (iso: string) => Date.parse(iso) / 1000;

describe("parseLog", () => {
  it("liest Einträge und ergänzt fehlende Felder wie Invoice Ninja", () => {
    expect(parseLog("[[100,200,\"Text\",false],[300,400],[500,0,\"\",true],[600]]")).toEqual([
      { start: 100, end: 200, text: "Text", billable: false },
      { start: 300, end: 400, text: "", billable: true },
      { start: 500, end: null, text: "", billable: true },
      { start: 600, end: null, text: "", billable: true },
    ]);
  });
  it.each([[false], [0], [""], ["0"]])("wertet %j im vierten Feld als nicht abrechenbar", (v) => {
    expect(parseLog(JSON.stringify([[1, 2, "", v]]))[0]!.billable).toBe(false);
  });
  it.each([[""], ["[]"], [null], [undefined]])("%j ergibt keine Einträge", (v) => {
    expect(parseLog(v)).toEqual([]);
  });
  it.each([["[[1,2"], ['{"a":1}'], ["[1,2]"], ['[["x",2]]'], ["[[0,2]]"], ["[[1,-2]]"]])("%s wirft", (v) => {
    expect(() => parseLog(v)).toThrow(/unlesbar/);
  });
});

describe("seconds", () => {
  const e = { start: 100, end: 160, text: "", billable: true };
  it("zählt laufende Einträge bis jetzt und nie negativ", () => {
    expect(seconds(e, 999)).toBe(60);
    expect(seconds({ ...e, end: null }, 130)).toBe(30);
    expect(seconds({ ...e, end: 50 }, 999)).toBe(0);
  });
});

describe("toLocal", () => {
  it("nennt Sekunden und Versatz in Winter, Sommer und UTC", () => {
    expect(toLocal(ts("2026-12-23T13:03:27Z"), BERLIN)).toBe("2026-12-23T14:03:27+01:00");
    expect(toLocal(ts("2026-07-01T22:00:00Z"), BERLIN)).toBe("2026-07-02T00:00:00+02:00");
    expect(toLocal(ts("2026-07-01T22:00:00Z"), "UTC")).toBe("2026-07-01T22:00:00+00:00");
  });
});

describe("standOf", () => {
  const withInvoice = (invoice?: Record<string, unknown>) => standOf({ invoice_id: "r1", invoice });
  it("leitet den Stand aus der Rechnung ab", () => {
    expect(standOf({ invoice_id: "" })).toEqual({ stand: "offen" });
    expect(withInvoice({ id: "r1", status_id: "1" })).toEqual({ stand: "im Entwurf" });
    for (const status_id of ["2", "3", "4"]) expect(withInvoice({ id: "r1", status_id })).toEqual({ stand: "abgerechnet" });
  });
  it("rät nicht, wenn die Rechnung fehlt", () => {
    expect(withInvoice()).toMatchObject({ stand: "unbekannt", hinweis: expect.stringContaining("nicht sichtbar") });
  });
  it("zählt gelöschte, stornierte und rückgängig gemachte Rechnungen als offen", () => {
    expect(withInvoice({ id: "r1", status_id: "2", is_deleted: true })).toMatchObject({ stand: "offen", hinweis: expect.stringContaining("gelöscht") });
    expect(withInvoice({ id: "r1", status_id: "5" })).toMatchObject({ stand: "offen", hinweis: expect.stringContaining("storniert") });
    expect(withInvoice({ id: "r1", status_id: "6" })).toMatchObject({ stand: "offen", hinweis: expect.stringContaining("rückgängig") });
  });
});
