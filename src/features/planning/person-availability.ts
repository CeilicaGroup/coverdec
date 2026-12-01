import type { SolverInput } from "./engine/solver-types";
import type { EngineBusySlot } from "./engine/types";
import { AFTERNOON_START, MORNING_END, MORNING_START } from "./engine/types";
import { getWindowsForDate, QUARTERS_PER_HOUR } from "./engine/slots/person-schedule";

const DAY_MS = 24 * 60 * 60 * 1000;
const QUARTER = 1 / QUARTERS_PER_HOUR;
const EPS = 1e-6;

type ScheduleInput = Pick<
  SolverInput,
  | "weekStart"
  | "weeklyByPerson"
  | "overridesByPerson"
  | "absences"
  | "holidays"
  | "bookedHours"
  | "firstSchedulableDayIndex"
  | "firstSchedulableWeekQuarter"
  | "horizonDays"
>;

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** Misma conversión minuto → franja que el solver: la comida no ocupa franjas. */
function minuteToSlot(minute: number): number {
  if (minute < MORNING_END * 60) return (minute - MORNING_START * 60) / 60;
  return MORNING_END - MORNING_START + Math.max(0, minute - AFTERNOON_START * 60) / 60;
}

/**
 * Cuartos de hora (en franjas) que el solver tiene disponibles para una persona un día: su horario,
 * menos ausencias y festivos y menos lo ya fichado (que el solver descuenta del principio del día).
 * Mismas reglas que `WorkerDayTimeline.build`.
 */
export function availableQuarters(input: ScheduleInput, personId: string, dayIndex: number): number[] {
  if (dayIndex < input.firstSchedulableDayIndex) return [];
  const date = new Date(input.weekStart.getTime() + dayIndex * DAY_MS);
  const iso = isoDay(date);
  if (input.holidays.some((h) => isoDay(h.date) === iso)) return [];

  const weekly = input.weeklyByPerson.get(personId) ?? [];
  const override = input.overridesByPerson.get(personId)?.find((o) => isoDay(o.date) === iso);
  const dayOfWeek = dayIndex + 1;
  const worksByDefault = dayOfWeek <= 5 || weekly.some((d) => d.dayOfWeek === dayOfWeek);
  const windows = override || worksByDefault ? getWindowsForDate(dayOfWeek, weekly, override) : [];
  const absences = input.absences.filter((a) => a.personId === personId && isoDay(a.date) === iso);

  let minutes: number[] = [];
  for (const w of windows) {
    for (let m = w.startMinutes; m + 15 <= w.endMinutes; m += 15) minutes.push(m);
  }
  for (const a of absences) {
    if (a.blockStartMinutes != null && a.blockEndMinutes != null) {
      minutes = minutes.filter((m) => m < a.blockStartMinutes! || m >= a.blockEndMinutes!);
    } else {
      minutes = minutes.slice(0, Math.max(0, minutes.length - Math.round(a.hours * QUARTERS_PER_HOUR)));
    }
  }
  const booked = input.bookedHours
    .filter((b) => b.personId === personId && isoDay(b.date) === iso)
    .reduce((sum, b) => sum + b.hours, 0);
  minutes = minutes.slice(Math.round(booked * QUARTERS_PER_HOUR));
  const firstWq = input.firstSchedulableWeekQuarter;
  if (firstWq != null && dayIndex === input.firstSchedulableDayIndex) {
    minutes = minutes.filter((m) => dayIndex * 96 + m / 15 >= firstWq);
  }
  return [...new Set(minutes.map(minuteToSlot))];
}

/**
 * Franjas ocupadas que ve el solver: las de cada persona y día fundidas y recortadas a su horario
 * disponible. El solver recoloca lo que no encaja (p. ej. con horas ya fichadas) y dos franjas
 * recolocadas en el mismo hueco dejarían el planning sin solución.
 */
export function clipBusySlots(
  rows: Array<{ personId: string; date: Date; startSlot: number; endSlot: number }>,
  input: ScheduleInput,
): EngineBusySlot[] {
  const byPersonDay = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = `${row.personId}|${isoDay(row.date)}`;
    byPersonDay.set(key, [...(byPersonDay.get(key) ?? []), row]);
  }

  const out: EngineBusySlot[] = [];
  for (const own of byPersonDay.values()) {
    const { personId, date } = own[0]!;
    const dayIndex = Math.round((date.getTime() - input.weekStart.getTime()) / DAY_MS);
    if (dayIndex < 0 || dayIndex >= (input.horizonDays ?? 5)) continue;
    const busy = availableQuarters(input, personId, dayIndex).filter((slot) =>
      own.some((r) => slot < r.endSlot - EPS && slot + QUARTER > r.startSlot + EPS),
    );
    let current: EngineBusySlot | undefined;
    for (const slot of busy) {
      if (current && Math.abs(slot - current.endSlot) < EPS) {
        current.endSlot = slot + QUARTER;
        current.hours = current.endSlot - current.startSlot;
      } else {
        current = { personId, date, startSlot: slot, endSlot: slot + QUARTER, hours: QUARTER };
        out.push(current);
      }
    }
  }
  return out;
}

/** Horas que le quedan libres a una persona en los días planificables de la semana. */
export function freeHoursInWeek(
  input: ScheduleInput & { busySlots: EngineBusySlot[] },
  personId: string,
): number {
  let quarters = 0;
  for (let dayIndex = 0; dayIndex < (input.horizonDays ?? 5); dayIndex += 1) {
    quarters += availableQuarters(input, personId, dayIndex).length;
  }
  const busy = input.busySlots
    .filter((b) => b.personId === personId)
    .reduce((sum, b) => sum + b.hours, 0);
  return quarters * QUARTER - busy;
}
