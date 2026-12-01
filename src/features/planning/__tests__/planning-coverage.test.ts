import { describe, expect, it } from "vitest";
import { coveredHoursByTask } from "../planning-coverage";

const today = new Date("2026-05-06T00:00:00.000Z");
const row = (date: string, startSlot: number, endSlot: number, taskId = "t1") => ({
  taskId,
  date: new Date(`${date}T00:00:00.000Z`),
  startSlot,
  endSlot,
  hours: endSlot - startSlot,
});

describe("coveredHoursByTask", () => {
  it("lo vencido no cubre; lo de hoy en adelante, sí", () => {
    const covered = coveredHoursByTask(
      [row("2026-05-05", 0, 8), row("2026-05-06", 0, 2), row("2026-05-20", 0, 3)],
      today,
    );
    expect(covered.get("t1")).toBe(5);
  });

  it("el mismo tramo de dos operarios cuenta una vez; dos tramos del mismo día, dos", () => {
    const covered = coveredHoursByTask(
      [row("2026-05-07", 0, 2), row("2026-05-07", 0, 2), row("2026-05-07", 4, 5)],
      today,
    );
    expect(covered.get("t1")).toBe(3);
  });

  it("lo de hoy cubre lo que falta por fichar hoy, nunca menos de cero ni de otro día", () => {
    const rows = [row("2026-05-06", 0, 4), row("2026-05-07", 0, 2)];
    expect(coveredHoursByTask(rows, today, new Map([["t1", 1]])).get("t1")).toBe(5);
    expect(coveredHoursByTask(rows, today, new Map([["t1", 6]])).get("t1")).toBe(2);
    expect(coveredHoursByTask(rows, today, new Map([["t2", 6]])).get("t1")).toBe(6);
  });
});
