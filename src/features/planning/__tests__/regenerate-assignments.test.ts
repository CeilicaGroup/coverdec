import { describe, expect, it } from "vitest";
import { TaskSystemKind } from "@/generated/prisma";
import { isManualRow, partitionWeekRows } from "../replan-scope";

const row = (id: string, date: string, isManual = false) => ({
  id,
  date: new Date(`${date}T00:00:00.000Z`),
  isManual,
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

describe("isManualRow", () => {
  const withExecutors = { systemKind: null, workOrder: { _count: { executors: 2 } } };

  it("la elección de operarios no es manual: se vuelve a aplicar al generar", () => {
    expect(isManualRow({ isOverride: true, task: withExecutors })).toBe(false);
  });

  it("las imprevistas y cualquier otro override, sí", () => {
    const manual = [
      { systemKind: TaskSystemKind.AD_HOC, workOrder: null },
      { ...withExecutors, systemKind: TaskSystemKind.AD_HOC },
      { systemKind: null, workOrder: { _count: { executors: 0 } } },
      { systemKind: null, workOrder: null },
    ];
    for (const task of manual) {
      expect(isManualRow({ isOverride: true, task })).toBe(true);
      expect(isManualRow({ isOverride: false, task })).toBe(false);
    }
  });
});
