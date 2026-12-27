import { describe, expect, it } from "vitest";
import { cents, selectBillable, servicePeriod, sumOf } from "../src/billing.js";

const zone = "Europe/Berlin";
const ts = (iso: string) => Date.parse(iso) / 1000;
/** Eintrag mit Beginn und Dauer in Sekunden */
const at = (iso: string, sec: number, billable = true) => [ts(iso), ts(iso) + sec, "", billable];
const DAY = "2026-11-10T08:00:00Z";
const task = (id: string, log: unknown, extra: Record<string, unknown> = {}) => ({
  id, description: "Startseite", project_id: "p1", project: { task_rate: 90 }, rate: 0, invoice_id: "", time_log: log, ...extra,
});
const withInvoice = (invoice?: Record<string, unknown>) => ({ invoice_id: "r1", invoice: invoice && { id: "r1", ...invoice } });
const one = (t: Record<string, unknown>, bis?: string) => selectBillable([t], { bis, zone });
const reason = (t: Record<string, unknown>, bis?: string) => one(t, bis).skipped[0]?.reason;

describe("selectBillable", () => {
  it("rechnet je Aufgabe mit gerundeten Stunden und lässt nicht abrechenbare Einträge weg", () => {
    // 1 h 0 min 18 s sind 1,005 h, kaufmännisch 1,01
    const { billable } = one(task("t1", [at(DAY, 3618), at("2026-11-11T08:00:00Z", 1800, false)]));
    expect(billable).toHaveLength(1);
    expect(billable[0]).toMatchObject({ text: "Startseite", hours: 1.01, rate: 90, amount: 90.9, nonBillableSeconds: 1800, first: ts(DAY), last: ts(DAY) + 3618 });
  });

  it("nimmt den Satz der Aufgabe vor dem des Projekts", () => {
    expect(one(task("t1", [at(DAY, 3600)], { rate: 80 })).billable[0]).toMatchObject({ rate: 80, amount: 80 });
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["laufendem Timer", task("t", [at(DAY, 60), [ts(DAY) + 90, 0]]), /Timer läuft/],
    ["unlesbaren Zeiten", task("t", "[[1,"), /unlesbar/],
    ["nur nicht abrechenbarer Zeit", task("t", [at(DAY, 3600, false)]), /keine abrechenbare Zeit/],
    ["weniger als 0,01 h", task("t", [at(DAY, 17)]), /keine abrechenbare Zeit/],
    ["leeren Zeiten", task("t", ""), /keine abrechenbare Zeit/],
    ["leerer Beschreibung", task("t", [at(DAY, 3600)], { description: " " }), /keine Beschreibung/],
    ["fehlendem Satz", task("t", [at(DAY, 3600)], { project: { task_rate: 0 } }), /Stundensatz/],
    ["unsichtbarer Rechnung", task("t", [at(DAY, 3600)], withInvoice()), /nicht sichtbar/],
  ])("lässt eine Aufgabe mit %s aus", (_, t, expected) => {
    const s = one(t);
    expect(s).toMatchObject({ billable: [], released: [], billed: [] });
    expect(s.skipped[0]!.reason).toMatch(expected);
  });

  it("lässt Aufgaben mit Zeiten nach dem Stichtag aus, auch über Mitternacht", () => {
    const night = task("t", [at("2026-12-31T21:00:00Z", 3 * 3600)]); // 22 bis 1 Uhr
    expect(reason(night, "2026-12-31")).toBe("Hat Zeiten nach dem 2026-12-31: 2,00 h davor, 1,00 h danach.");
    expect(one(night, "2027-01-01").billable).toHaveLength(1);
    expect(one(night).billable).toHaveLength(1);
    // Ende genau um Mitternacht liegt noch am Stichtag
    expect(one(task("t", [at("2026-12-31T21:00:00Z", 2 * 3600)]), "2026-12-31").billable).toHaveLength(1);
  });

  it("zählt auch nicht abrechenbare Zeiten nach dem Stichtag", () => {
    const t = task("t", [at("2026-12-30T08:00:00Z", 3600), at("2027-01-04T08:00:00Z", 2 * 3600, false)]);
    expect(reason(t, "2026-12-31")).toBe("Hat Zeiten nach dem 2026-12-31: 1,00 h davor, 2,00 h danach.");
  });

  it("trennt gültige Rechnungen von stornierten, rückgängig gemachten und gelöschten", () => {
    const log = [at(DAY, 3600)];
    for (const status_id of ["1", "2", "3", "4"]) expect(one(task("t", log, withInvoice({ status_id })))).toMatchObject({ billable: [], released: [], billed: [{}] });
    for (const i of [{ status_id: "5" }, { status_id: "6" }, { status_id: "1", is_deleted: true }]) {
      expect(one(task("t", log, withInvoice(i)))).toMatchObject({ billable: [], released: [{ hours: 1 }], billed: [] });
    }
    // Auch bei stornierter Rechnung gelten die übrigen Regeln
    expect(reason(task("t", [[ts(DAY), 0]], withInvoice({ status_id: "5" })))).toMatch(/Timer/);
  });
});

describe("servicePeriod", () => {
  const period = (...logs: unknown[][][]) => servicePeriod(selectBillable(logs.map((l, i) => task(`t${i}`, l)), { zone }).billable, zone);
  it("kürzt gleiche Tage, Monate und Jahre", () => {
    expect(period([at(DAY, 60)])).toBe("10.11.2026");
    expect(period([at("2026-11-21T08:00:00Z", 60)], [at(DAY, 60)])).toBe("10.–21.11.2026");
    expect(period([at(DAY, 60), at("2026-12-05T08:00:00Z", 60)])).toBe("10.11.–05.12.2026");
    expect(period([at("2026-12-28T08:00:00Z", 60), at("2027-01-05T08:00:00Z", 60)])).toBe("28.12.2026–05.01.2027");
  });
  it("rechnet in Ortszeit, zählt Mitternacht zum Vortag und nur abrechenbare Einträge", () => {
    expect(period([at("2026-11-30T21:00:00Z", 2 * 3600)])).toBe("30.11.2026");
    expect(period([at("2026-11-30T23:30:00Z", 60)])).toBe("01.12.2026");
    expect(period([at(DAY, 60), at("2026-12-05T08:00:00Z", 60, false)])).toBe("10.11.2026");
  });
  it("lässt Einträge ohne Dauer weg", () => {
    expect(period([at("2026-11-02T08:00:00Z", 0), at(DAY, 60), at("2026-12-05T08:00:00Z", -60)])).toBe("10.11.2026");
  });
});

describe("Beträge", () => {
  it("rundet kaufmännisch trotz Gleitkomma", () => {
    expect(cents(0.15 * 90.5)).toBe(13.58);
    expect(cents(1.15 * 90)).toBe(103.5);
  });
  it("summiert gerundete Aufgaben", () => {
    // 0,15 h und 0,95 h zu 92,50: 13,875 und 87,875 werden 13,88 und 87,88. Beide Summen sind als Gleitkommazahl ungenau.
    const project = { task_rate: 92.5 };
    const { billable } = selectBillable([task("a", [at(DAY, 540)], { project }), task("b", [at(DAY, 3420)], { project })], { zone });
    expect(sumOf(billable)).toEqual({ hours: 1.1, amount: 101.76 });
  });
});
