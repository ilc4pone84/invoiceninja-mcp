import { describe, expect, it } from "vitest";
import { checkEntry, insertEntry, localToUnix, sameLog, serializeLog } from "../src/timeedit.js";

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
