import { describe, expect, it } from "vitest";
import { billingType, clip, dayEnd, dayStart, parseLog, parseLogForChange, rateOf, seconds, standOf, summarize, toLocal } from "../src/timelog.js";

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

describe("parseLogForChange", () => {
  it("erlaubt fehlende Felder und einen leeren Text", () => {
    const log = [[1, 2], [3, 4, null], [5, 6, "", false], [7]];
    expect(parseLogForChange(JSON.stringify(log))).toEqual(parseLog(log));
    expect(parseLogForChange("")).toEqual([]);
  });
  it.each<[string, unknown[]]>([["Zahl als Text", [1, 2, 42]], ["false als Text", [1, 2, false, true]], ["fünftes Feld", [1, 2, "", true, null]]])(
    "wirft, was parseLog noch liest: %s",
    (_, entry) => {
      expect(parseLog([[3, 4], entry])).toHaveLength(2);
      expect(() => parseLogForChange([[3, 4], entry])).toThrow(/unerwartetes Format/);
    },
  );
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

describe("dayStart und dayEnd", () => {
  const hoursOf = (day: string, zone = BERLIN) => (dayEnd(day, zone) - dayStart(day, zone)) / 3600;
  it("beginnt um Mitternacht der Zeitzone", () => {
    expect(dayStart("2026-12-01", BERLIN)).toBe(ts("2026-11-30T23:00:00Z"));
    expect(dayStart("2026-07-01", BERLIN)).toBe(ts("2026-06-30T22:00:00Z"));
    expect(dayStart("2026-07-01", "America/New_York")).toBe(ts("2026-07-01T04:00:00Z"));
    expect(dayEnd("2026-12-31", BERLIN)).toBe(ts("2026-12-31T23:00:00Z"));
  });
  it("kennt die Zeitumstellung", () => {
    expect(hoursOf("2026-03-29")).toBe(23);
    expect(hoursOf("2026-10-25")).toBe(25);
    expect(hoursOf("2026-10-26")).toBe(24);
  });
  it("beginnt später, wenn es Mitternacht nicht gibt", () => {
    // Chile stellt um 24 Uhr auf 1 Uhr vor
    expect(toLocal(dayStart("2025-09-07", "America/Santiago"), "America/Santiago")).toBe("2025-09-07T01:00:00-03:00");
  });
  it.each([["2026-02-30"], ["2026-13-01"]])("lehnt %s ab", (day) => {
    expect(() => dayStart(day, BERLIN)).toThrow(/Ungültiges Datum/);
    expect(() => dayEnd(day, BERLIN)).toThrow(/Ungültiges Datum/);
  });
});

describe("clip", () => {
  const e = { start: 100, end: 200, text: "", billable: true };
  it("schneidet an beiden Rändern", () => {
    expect(clip(e, 0, 1000, 999)).toBe(100);
    expect(clip(e, 150, 1000, 999)).toBe(50);
    expect(clip(e, 0, 120, 999)).toBe(20);
    expect(clip(e, 200, 300, 999)).toBe(0);
    expect(clip(e, 0, 100, 999)).toBe(0);
  });
  it("zählt laufende Einträge bis jetzt, höchstens bis zum Ende des Zeitraums", () => {
    expect(clip({ ...e, end: null }, 0, 1000, 130)).toBe(30);
    expect(clip({ ...e, end: null }, 0, 120, 130)).toBe(20);
  });
});

describe("summarize", () => {
  const H = 3600;
  const now = ts("2027-03-01T00:00:00Z");
  const month = (m: string, last: string) => ({ from: dayStart(`${m}-01`, BERLIN), to: dayEnd(`${m}-${last}`, BERLIN), now });
  const november = month("2026-11", "30");
  const december = month("2026-12", "31");
  const at = (iso: string, h: number, billable = true) => [ts(iso), ts(iso) + h * H, "", billable];
  const task = (log: unknown[][], extra: Record<string, unknown> = {}) => ({ id: "t", project_id: "p1", project: { name: "Relaunch" }, invoice_id: "", time_log: JSON.stringify(log), ...extra });
  const invoice = (status_id: string) => ({ invoice_id: "r1", invoice: { id: "r1", status_id } });

  it("teilt einen Eintrag über die Monatsgrenze", () => {
    // 30.11. 22:00 bis 1.12. 02:00 Ortszeit
    const tasks = [task([at("2026-11-30T21:00:00Z", 4)])];
    for (const period of [november, december]) {
      const s = summarize(tasks, period);
      expect(s.total.billable.offen.seconds).toBe(2 * H);
      expect(s.cut).toBe(1);
    }
  });

  it("ergibt über alle Monate genau die erfasste Zeit", () => {
    const tasks = [task([at("2026-10-24T22:00:00Z", 30), at("2026-11-30T20:13:07Z", 9), at("2026-12-31T22:59:59Z", 1), [ts("2026-10-31T22:30:00Z"), ts("2026-10-31T23:30:07Z"), "", true]])];
    const months = [month("2026-10", "31"), november, december, month("2027-01", "31")];
    expect(months.reduce((a, m) => a + summarize(tasks, m).total.billable.offen.seconds, 0)).toBe(41 * H + 7);
  });

  it("trennt nach Stand und Projekt, nicht abrechenbar daneben", () => {
    const day = "2026-12-10T08:00:00Z";
    const s = summarize(
      [
        task([at(day, 1), at(day, 2, false)]),
        task([at(day, 3)], invoice("1")),
        task([at(day, 4)], invoice("4")),
        task([at(day, 5)], { invoice_id: "r9" }),
        task([at(day, 6)], { project_id: "p2", project: { name: "Shop" } }),
      ],
      december,
    );
    expect(s.projects.map((p) => [p.project.id, p.project.name])).toEqual([["p1", "Relaunch"], ["p2", "Shop"]]);
    expect(s.projects[0]).toMatchObject({
      billable: { offen: { seconds: H }, "im Entwurf": { seconds: 3 * H }, abgerechnet: { seconds: 4 * H }, unbekannt: { seconds: 5 * H } },
      nonBillable: 2 * H,
    });
    expect(s.total).toMatchObject({
      billable: { offen: { seconds: 7 * H }, "im Entwurf": { seconds: 3 * H }, abgerechnet: { seconds: 4 * H }, unbekannt: { seconds: 5 * H } },
      nonBillable: 2 * H,
    });
    expect(s.unknown).toEqual({ tasks: 1, seconds: 5 * H });
    expect(s.cut).toBe(0);
  });

  it("lässt Aufgaben ohne Projekt und mit unlesbaren Zeiten aus den Summen und meldet sie", () => {
    const s = summarize([task([at("2026-12-10T08:00:00Z", 3)], { project_id: "" }), task([], { id: "kaputt", time_log: "[[" })], december);
    expect(s.projects).toEqual([]);
    expect(s.total.billable.offen.seconds).toBe(0);
    expect(s.noProject).toEqual({ tasks: 1, seconds: 3 * H });
    expect(s.unreadable.map((t) => t.id)).toEqual(["kaputt"]);
  });

  it("meldet Aufgaben ohne Projekt nur mit Stunden im Zeitraum", () => {
    const s = summarize([task([at("2026-11-10T08:00:00Z", 3)], { project_id: "" })], december);
    expect(s.noProject).toEqual({ tasks: 0, seconds: 0 });
  });

  it("behält ein Projekt mit ausschließlich nicht abrechenbaren Stunden", () => {
    const s = summarize([task([at("2026-12-10T08:00:00Z", 2, false)])], december);
    expect(s.projects.map((p) => [p.project.id, p.nonBillable])).toEqual([["p1", 2 * H]]);
  });

  it("nennt laufende Timer und lässt Projekte ohne Stunden im Zeitraum weg", () => {
    const start = ts("2026-12-15T10:00:00Z");
    const tasks = [task([[start, 0]]), task([at("2026-11-10T08:00:00Z", 1)], { project_id: "p2" })];
    const s = summarize(tasks, { ...december, now: start + H });
    expect(s.projects).toHaveLength(1);
    expect(s.projects[0]).toMatchObject({ billable: { offen: { seconds: H } }, running: [{ since: start }] });
    expect(s.cut).toBe(0);
  });

  it("rechnet Beträge mit dem Satz der Aufgabe vor dem des Projekts und trennt Stunden ohne Satz", () => {
    const day = "2026-12-10T08:00:00Z";
    const project = { name: "Relaunch", task_rate: 90 };
    const s = summarize(
      [task([at(day, 2), at(day, 1, false)], { project }), task([at(day, 1)], { project, rate: 120 }), task([at(day, 3)], { project_id: "p2", project: { task_rate: 0 }, rate: 0 })],
      december,
    );
    expect(s.projects[0]!.billable.offen).toEqual({ seconds: 3 * H, amount: 300, unrated: 0 });
    expect(s.projects[1]!.billable.offen).toEqual({ seconds: 3 * H, amount: 0, unrated: 3 * H });
    expect(s.total.billable.offen).toEqual({ seconds: 6 * H, amount: 300, unrated: 3 * H });
  });

  it("zählt für das Kontingent alle abrechenbaren Stunden seit Beginn, auch aus Aufgaben außerhalb des Zeitraums", () => {
    const project = { name: "Relaunch", task_rate: 100 };
    const s = summarize(
      [task([at("2026-11-10T08:00:00Z", 4), at("2026-11-11T08:00:00Z", 1, false)], { project }), task([at("2026-12-10T08:00:00Z", 2)], { project })],
      december,
    );
    expect(s.projects[0]!.billable.offen.seconds).toBe(2 * H);
    expect(s.projects[0]!.sinceStart).toEqual({ seconds: 6 * H, amount: 600, unrated: 0 });
  });
});

describe("Festpreis", () => {
  it("erkennt nur die zwei Werte", () => {
    expect(billingType({ custom_value1: "Time & Material" })).toBe("Time & Material");
    expect(billingType({ custom_value1: "Festpreis" })).toBe("Festpreis");
    for (const p of [{ custom_value1: "" }, { custom_value1: "festpreis" }, {}, undefined]) expect(billingType(p)).toBeUndefined();
  });

  it("zählt Stunden ohne gültige Rechnung getrennt statt als offen, das Budget zählt sie mit", () => {
    const day = ts("2026-12-10T08:00:00Z");
    const task = (hours: number, extra = {}) => ({
      id: "t", project_id: "p1", project: { custom_value1: "Festpreis", task_rate: 100 }, invoice_id: "", time_log: [[day, day + hours * 3600]], ...extra,
    });
    const billed = (status_id: string) => ({ invoice_id: "r1", invoice: { id: "r1", status_id } });
    const s = summarize([task(1), task(2, billed("4")), task(4, billed("5"))], { from: day, to: day + 86_400, now: day + 86_400 });
    expect(s.total.billable).toMatchObject({ offen: { seconds: 0 }, festpreis: { seconds: 5 * 3600, amount: 500 }, abgerechnet: { seconds: 2 * 3600 } });
    expect(s.released.tasks).toBe(0);
    expect(s.projects[0]!.sinceStart.seconds).toBe(7 * 3600);
  });
});

describe("rateOf", () => {
  it("nimmt den Satz der Aufgabe, sonst den des Projekts, sonst keinen", () => {
    expect(rateOf({ rate: 120, project: { task_rate: 90 } })).toBe(120);
    expect(rateOf({ rate: 0, project: { task_rate: 90 } })).toBe(90);
    expect(rateOf({ rate: 0, project: { task_rate: 0 } })).toBeUndefined();
    expect(rateOf({ rate: 0 })).toBeUndefined();
  });
});
