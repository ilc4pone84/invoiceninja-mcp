import { describe, expect, it } from "vitest";
import { checkEntry, localToUnix, serializeLog } from "../src/timeedit.js";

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
