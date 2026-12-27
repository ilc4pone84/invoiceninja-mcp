import { describe, expect, it } from "vitest";
import { changeEntry, checkEntry, findOverlaps, findRunning, findStart, insertEntry, localToUnix, removeEntry, sameLog, serializeLog, stopEntry } from "../src/timeedit.js";

const BERLIN = "Europe/Berlin";
const ts = (iso: string) => Date.parse(iso) / 1000;

describe("localToUnix", () => {
  it.each([
    ["Winterzeit", "2026-12-22T09:00", "2026-12-22T08:00:00Z"],
    ["Sommerzeit", "2026-07-01T09:00", "2026-07-01T07:00:00Z"],
    ["Sekunden", "2026-12-22T09:00:07", "2026-12-22T08:00:07Z"],
    ["vor der Umstellung im März", "2026-03-29T01:59", "2026-03-29T00:59:00Z"],
    ["nach der Umstellung im März", "2026-03-29T03:00", "2026-03-29T01:00:00Z"],
    ["vor der doppelten Stunde", "2026-10-25T01:59", "2026-10-24T23:59:00Z"],
    ["nach der doppelten Stunde", "2026-10-25T03:00", "2026-10-25T02:00:00Z"],
  ])("rechnet um: %s", (_, local, utc) => {
    expect(localToUnix(local, BERLIN)).toBe(ts(utc));
  });
  it("nutzt die angegebene Zeitzone", () => {
    expect(localToUnix("2026-12-22T09:00", "America/New_York")).toBe(ts("2026-12-22T14:00:00Z"));
  });
  it.each([["2026-03-29T02:30"], ["2026-02-30T09:00"], ["2026-12-22T25:00"]])("%s gibt es nicht", (local) => {
    expect(() => localToUnix(local, BERLIN)).toThrow(/gibt es nicht/);
  });
  it.each([["2026-10-25T02:00"], ["2026-10-25T02:59:59"]])("%s gibt es doppelt", (local) => {
    expect(() => localToUnix(local, BERLIN)).toThrow(/doppelt/);
  });
});

describe("serializeLog", () => {
  it("schreibt immer vier Felder, ein laufender Eintrag endet mit 0", () => {
    const log = serializeLog([
      { start: 100, end: 200, text: "Text", billable: false },
      { start: 300, end: null, text: "", billable: true },
    ]);
    expect(JSON.parse(log)).toEqual([[100, 200, "Text", false], [300, 0, "", true]]);
  });
});

describe("checkEntry", () => {
  const check = (start: number, end: number | null) => () => checkEntry({ start, end, text: "", billable: true }, 1000);
  it("nimmt Zeiten bis jetzt an", () => {
    expect(check(900, 1000)).not.toThrow();
    expect(check(1000, null)).not.toThrow();
  });
  it("lehnt ein Ende vor oder gleich dem Beginn ab", () => {
    expect(check(900, 800)).toThrow(/nach dem Beginn/);
    expect(check(900, 900)).toThrow(/nach dem Beginn/);
  });
  it("lehnt Zeiten in der Zukunft ab", () => {
    expect(check(900, 1001)).toThrow(/Zukunft/);
    expect(check(1001, null)).toThrow(/Zukunft/);
  });
  it("lehnt einen Beginn ab, den parseLog nicht mehr lesen könnte", () => {
    expect(check(1, 1000)).not.toThrow();
    expect(check(0, 1000)).toThrow(/1970/);
    expect(check(-1, null)).toThrow(/1970/);
  });
});

describe("insertEntry", () => {
  const e = (start: number, end: number | null, text = "") => ({ start, end, text, billable: true });
  const old = [e(100, 200, "a"), e(300, 400, "b")];
  it.each([
    ["davor", 50, 100, [50, 100, 300]],
    ["genau dazwischen", 200, 300, [100, 200, 300]],
    ["danach", 400, 500, [100, 300, 400]],
  ])("fügt sortiert ein, angrenzend ist erlaubt: %s", (_, start, end, starts) => {
    const next = insertEntry(old, e(start, end));
    expect(next.map((x) => x.start)).toEqual(starts);
    expect(next).toEqual(expect.arrayContaining(old));
  });
  it.each([["am Anfang", 150, 250], ["am Ende", 250, 301], ["umschließend", 50, 500], ["innerhalb", 320, 350], ["gleich", 100, 200]])(
    "lehnt eine Überschneidung ohne Texte ab: %s",
    (_, start, end) => {
      expect(() => insertEntry(old, e(start, end, "geheim"))).toThrow(/^Die Zeit überschneidet sich mit einem vorhandenen Eintrag dieser Aufgabe\. aufgabe_anzeigen/);
    },
  );
  it("lässt einen laufenden Eintrag am Ende und lehnt Zeiten nach seinem Beginn ab", () => {
    const running = [e(300, null)];
    expect(insertEntry(running, e(100, 300)).map((x) => x.end)).toEqual([300, null]);
    expect(() => insertEntry(running, e(400, 500))).toThrow(/überschneidet/);
  });
});

describe("sameLog", () => {
  const entry = { start: 100, end: 200, text: "a", billable: true };
  it("erkennt jede Abweichung", () => {
    expect(sameLog([entry], [{ ...entry }])).toBe(true);
    for (const other of [{ start: 99 }, { end: null }, { text: "b" }, { billable: false }]) expect(sameLog([entry], [{ ...entry, ...other }])).toBe(false);
    expect(sameLog([entry], [])).toBe(false);
  });
});

describe("findStart", () => {
  it.each([
    ["mit Versatz", "2026-12-23T14:03:27+01:00", "2026-12-23T13:03:27Z"],
    ["mit fremdem Versatz", "2026-12-23T13:03:27Z", "2026-12-23T13:03:27Z"],
    ["Ortszeit", "2026-12-23T14:03:27", "2026-12-23T13:03:27Z"],
    ["doppelte Stunde, Sommerzeit", "2026-10-25T02:30:00+02:00", "2026-10-25T00:30:00Z"],
    ["doppelte Stunde, Winterzeit", "2026-10-25T02:30:00+01:00", "2026-10-25T01:30:00Z"],
  ])("liest den Beginn: %s", (_, beginn, utc) => {
    expect(findStart(beginn, BERLIN)).toBe(ts(utc));
  });
  it("verlangt in der doppelten Stunde den Versatz und nennt beide Möglichkeiten", () => {
    expect(() => findStart("2026-10-25T02:30", BERLIN)).toThrow(/mit Versatz angeben: 2026-10-25T02:30:00\+02:00 oder 2026-10-25T02:30:00\+01:00/);
  });
  it.each(["2026-02-30T09:00+01:00", "2026-02-30T09:00"])("%s gibt es nicht", (beginn) => {
    expect(() => findStart(beginn, BERLIN)).toThrow(/gibt es nicht/);
  });
});

describe("changeEntry und removeEntry", () => {
  const a = { start: 100, end: 200, text: "a", billable: true };
  const b = { start: 300, end: 400, text: "b", billable: false };
  const running = { start: 500, end: null, text: "c", billable: true };
  const all = [a, b, running];

  it("ersetzt nur diesen Eintrag und sortiert neu", () => {
    const next = { ...a, start: 420, end: 480 };
    expect(changeEntry(all, a, next, 1000)).toEqual([b, next, running]);
  });
  it("vergleicht nicht mit der alten Fassung des Eintrags", () => {
    const next = { ...a, start: 150, end: 250 };
    expect(changeEntry(all, a, next, 1000)).toEqual([next, b, running]);
  });
  it.each([
    ["Überschneidung", { end: 301 }, /überschneidet/],
    ["Ende vor Beginn", { start: 200 }, /nach dem Beginn/],
    ["Zukunft", { start: 600, end: 1001 }, /Zukunft/],
  ])("lehnt ab: %s", (_, wrong, message) => {
    expect(() => changeEntry([a, b], a, { ...a, ...wrong }, 1000)).toThrow(message);
  });
  it("lässt ein unverändertes Ende in der Zukunft stehen, aber keine neue Zeit dort zu", () => {
    const rounded = { ...b, end: 1100 };
    const change = (times: { start?: number; end?: number }) => () => changeEntry([a, rounded], rounded, { ...rounded, ...times }, 1000);
    expect(change({ start: 250 })()).toEqual([a, { ...rounded, start: 250 }]);
    expect(change({ end: 1000 })()).toEqual([a, { ...rounded, end: 1000 }]);
    expect(change({ start: 1001 })).toThrow(/Zukunft/);
    expect(change({ end: 1099 })).toThrow(/Zukunft/);
    expect(change({ start: 1100 })).toThrow(/nach dem Beginn/);
    expect(change({ start: 150 })).toThrow(/überschneidet/);
  });
  it("ändert den Text auch bei einem Eintrag, dessen Zeiten nicht mehr durchgingen", () => {
    const odd = { ...b, end: b.start };
    expect(changeEntry([a, odd], odd, { ...odd, text: "neu" }, 1000)).toEqual([a, { ...odd, text: "neu" }]);
  });
  it("ändert Beginn und Text eines laufenden Eintrags, setzt aber kein Ende", () => {
    const next = { ...running, start: 450, text: "neu" };
    expect(changeEntry(all, running, next, 1000)).toEqual([a, b, next]);
    expect(() => changeEntry(all, running, { ...running, end: 600 }, 1000)).toThrow(/läuft noch.*timer_stoppen/);
  });
  it("entfernt genau einen Eintrag, auch den letzten, aber keinen laufenden", () => {
    expect(removeEntry(all, a)).toEqual([b, running]);
    expect(removeEntry([a], a)).toEqual([]);
    expect(() => removeEntry(all, running)).toThrow(/läuft noch.*timer_stoppen/);
  });
});

describe("findOverlaps", () => {
  const e = (start: number, end: number | null) => ({ start, end, text: "", billable: true });
  const find = (other: ReturnType<typeof e>, entry = e(100, 200)) =>
    findOverlaps([{ task: { id: "t2" }, entries: [other] }], "t1", entry, 150).map(({ task, from, to }) => [task.id, from, to]);

  it.each([
    ["davor angrenzend", e(50, 100)],
    ["danach angrenzend", e(200, 300)],
    ["ohne Dauer", e(120, 120)],
  ])("keine Überschneidung: %s", (_, other) => {
    expect(find(other)).toEqual([]);
  });
  it.each([
    ["ragt hinein", e(50, 101), [100, 101]],
    ["umschließt", e(50, 300), [100, 200]],
    ["liegt darin", e(120, 130), [120, 130]],
    ["läuft, zählt bis jetzt", e(120, null), [120, 150]],
  ])("nennt den gemeinsamen Zeitraum: %s", (_, other, span) => {
    expect(find(other)).toEqual([["t2", ...span]]);
  });
  it("zählt auch einen laufenden neuen Eintrag nur bis jetzt", () => {
    expect(find(e(120, 300), e(100, null))).toEqual([["t2", 120, 150]]);
    expect(find(e(150, 300), e(100, null))).toEqual([]);
  });
  it("lässt die eigene Aufgabe weg", () => {
    expect(findOverlaps([{ task: { id: "t1" }, entries: [e(100, 200)] }], "t1", e(100, 200), 300)).toEqual([]);
  });
});

describe("findRunning und stopEntry", () => {
  const start = ts("2026-12-22T08:00:00Z");
  const done = { start: start - 200, end: start - 100, text: "a", billable: true };
  const running = { start, end: null, text: "geheim", billable: false };
  const HOURS_10 = 36_000;

  it("findet laufende Einträge aller Aufgaben", () => {
    const task = (id: string, entries: Array<typeof done | typeof running>) => ({ task: { id }, entries });
    const found = findRunning([task("t1", [done]), task("t2", [done, running]), task("t3", [])]);
    expect(found).toEqual([{ task: { id: "t2" }, entry: running }]);
  });
  it("stoppt bis kurz vor 10 Stunden jetzt und lässt alles andere gleich", () => {
    const now = start + HOURS_10 - 1;
    const entry = { ...running, end: now };
    expect(stopEntry([done, running], undefined, now, BERLIN)).toEqual({ next: [done, entry], entry });
  });
  it("verlangt ab genau 10 Stunden ein Ende und nennt den Beginn ohne Text", () => {
    const stop = () => stopEntry([running], undefined, start + HOURS_10, BERLIN);
    expect(stop).toThrow(/seit 2026-12-22T09:00:00\+01:00.*ende angeben/);
    expect(stop).not.toThrow(/geheim/);
  });
  it("nimmt mit ausdrücklichem Ende auch mehr als 10 Stunden an", () => {
    const end = start + HOURS_10 + 60;
    expect(stopEntry([running], end, end, BERLIN).entry.end).toBe(end);
  });
  it.each([
    ["Ende gleich dem Beginn", [running], start, /nach dem Beginn/],
    ["Ende in der Zukunft", [running], start + 101, /Zukunft/],
    ["kein laufender Eintrag", [done], undefined, /läuft kein Timer/],
  ])("lehnt ab: %s", (_, entries, end, message) => {
    expect(() => stopEntry(entries, end, start + 100, BERLIN)).toThrow(message);
  });
  it("nennt das späteste Ende, wenn ein späterer Eintrag im Weg ist", () => {
    const later = (from: number) => ({ start: start + from, end: start + from + 60, text: "geheim", billable: true });
    const entries = [done, running, later(1800), later(3600)];
    const now = start + 7200;
    for (const end of [undefined, start + 1801]) {
      const stop = () => stopEntry(entries, end, now, BERLIN);
      expect(stop).toThrow(/^Ab 2026-12-22T09:30:00\+01:00 .*als ende angeben/);
      expect(stop).not.toThrow(/geheim/);
    }
    // Angrenzen ist erlaubt.
    expect(stopEntry(entries, start + 1800, now, BERLIN).entry.end).toBe(start + 1800);
  });
});
