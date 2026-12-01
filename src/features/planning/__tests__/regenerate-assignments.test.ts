import { describe, expect, it } from "vitest";
import { partitionWeekRows } from "../replan-scope";

const row = (id: string, date: string, isOverride = false) => ({
  id,
  date: new Date(`${date}T00:00:00.000Z`),
  isOverride,
});

describe("partitionWeekRows", () => {
  it("solo se sustituye lo no manual desde el corte; lo anterior y lo manual se conservan, fila a fila", () => {
    const rows = [
      row("lunes", "2026-05-04"),
      row("martes-manual", "2026-05-05", true),
      row("miercoles", "2026-05-06"),
      row("jueves-manual", "2026-05-07", true),
      row("sabado", "2026-05-09"),
    ];
    const { kept, replaced } = partitionWeekRows(rows, new Date("2026-05-06T00:00:00.000Z"));
    expect(kept.map((r) => r.id)).toEqual(["lunes", "martes-manual", "jueves-manual"]);
    expect(replaced.map((r) => r.id)).toEqual(["miercoles", "sabado"]);
  });
});
