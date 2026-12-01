import { describe, expect, it } from "vitest";
import { defaultWeeklyTemplate } from "../engine/slots/person-schedule";
import { availableQuarters, clipBusySlots, freeHoursInWeek } from "../person-availability";

const weekStart = new Date("2026-05-04T00:00:00.000Z");
const date = (offset: number) => new Date(weekStart.getTime() + offset * 86_400_000);
const base = {
  weekStart,
  weeklyByPerson: new Map([["p1", defaultWeeklyTemplate()]]),
  overridesByPerson: new Map(),
  absences: [],
  holidays: [],
  bookedHours: [],
  firstSchedulableDayIndex: 0,
};
const busy = (startSlot: number, endSlot: number, offset = 2) => ({
  personId: "p1",
  date: date(offset),
  startSlot,
  endSlot,
});
const ranges = (slots: ReturnType<typeof clipBusySlots>) => slots.map((s) => [s.startSlot, s.endSlot, s.hours]);

describe("availableQuarters", () => {
  it("jornada estándar: 8 h sin la comida; fines de semana, nada", () => {
    expect(availableQuarters(base, "p1", 0)).toHaveLength(32);
    expect(availableQuarters({ ...base, horizonDays: 6 }, "p1", 5)).toEqual([]);
  });

  it("descuenta festivos, ausencias, fichado (desde el principio) y días antes del primero", () => {
    expect(availableQuarters({ ...base, holidays: [{ date: date(2) }] }, "p1", 2)).toEqual([]);
    expect(availableQuarters({ ...base, firstSchedulableDayIndex: 3 }, "p1", 2)).toEqual([]);
    expect(
      availableQuarters({ ...base, bookedHours: [{ personId: "p1", date: date(2), hours: 3 }] }, "p1", 2)[0],
    ).toBe(3);
    const morningOff = { personId: "p1", date: date(2), hours: 6, blockStartMinutes: 480, blockEndMinutes: 840 };
    expect(availableQuarters({ ...base, absences: [morningOff] }, "p1", 2)[0]).toBe(6);
  });

  it("el sábado solo cuenta con excepción de horario", () => {
    const overridesByPerson = new Map([
      ["p1", [{ date: date(5), windows: [{ startMinutes: 480, endMinutes: 600 }] }]],
    ]);
    expect(availableQuarters({ ...base, overridesByPerson, horizonDays: 6 }, "p1", 5)).toHaveLength(8);
  });
});

describe("clipBusySlots", () => {
  it("funde las franjas de una persona y día aunque se solapen o se toquen", () => {
    expect(ranges(clipBusySlots([busy(0, 2), busy(1, 3), busy(3, 4), busy(6, 7)], base))).toEqual([
      [0, 4, 4],
      [6, 7, 1],
    ]);
  });

  it("hoy con 3 h fichadas: de 0-2 y 2-4 solo queda ocupado lo que sigue disponible", () => {
    const booked = { ...base, bookedHours: [{ personId: "p1", date: date(2), hours: 3 }] };
    expect(ranges(clipBusySlots([busy(0, 2), busy(2, 4)], booked))).toEqual([[3, 4, 1]]);
    expect(clipBusySlots([busy(0, 2)], booked)).toEqual([]);
  });

  it("ignora días fuera de la semana y lo que cae fuera de su horario", () => {
    const reduced = {
      ...base,
      weeklyByPerson: new Map([["p1", [{ dayOfWeek: 3, windows: [{ startMinutes: 480, endMinutes: 720 }] }]]]),
    };
    expect(ranges(clipBusySlots([busy(2, 8), busy(0, 8, 9)], reduced))).toEqual([[2, 4, 2]]);
  });

  it("las horas libres de la semana descuentan lo ocupado", () => {
    const busySlots = clipBusySlots([busy(0, 8), busy(0, 8, 3)], base);
    expect(freeHoursInWeek({ ...base, busySlots }, "p1")).toBe(24);
    const fromWednesday = { ...base, firstSchedulableDayIndex: 2, busySlots };
    expect(freeHoursInWeek(fromWednesday, "p1")).toBe(8);
  });
});
