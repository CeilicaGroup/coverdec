import { vi } from "vitest";
import { SOLVER_NO_CANDIDATE_PREFIX } from "@/features/planning/engine";
import type { SolveRequestPayload } from "@/features/planning/engine/solver-types";

export interface SolverResponse {
  assignments: Array<{
    taskId: string;
    personId: string;
    date: string;
    startSlot: number;
    endSlot: number;
    hours: number;
    process: string;
    isAfternoon: boolean;
  }>;
  warnings: Array<{ taskId: string; reason: string }>;
  unscheduledHours: number;
}

const DAY_MS = 86_400_000;
const DAY_QUARTERS = 32; // 8–14 y 15–17, sin la comida (franjas 0–8)

function isoDay(weekStart: string, day: number): string {
  return new Date(new Date(`${weekStart}T00:00:00.000Z`).getTime() + day * DAY_MS).toISOString().slice(0, 10);
}

/** Cuarto de semana natural (0 = lunes 00:00) → cuarto productivo (32 por día). */
function productiveQuarter(weekQuarter: number): number {
  const day = Math.floor(weekQuarter / 96);
  const minute = (weekQuarter % 96) * 15;
  const inDay =
    minute < 480 ? 0 : minute < 840 ? (minute - 480) / 15 : minute < 900 ? 24 : 24 + (minute - 900) / 15;
  return day * DAY_QUARTERS + Math.min(DAY_QUARTERS, inDay);
}

/**
 * Reparto voraz con las restricciones duras del solver real (primer día, ocupado, fichado, ausencias,
 * cadena, responsable, operario único por OT, operarios a la vez): sirve para probar qué se le pide y
 * qué se guarda, no la optimización. Franjas ocupadas solapadas = sin solución, como el real.
 */
export function greedySolve(payload: SolveRequestPayload): SolverResponse {
  const { weekStart } = payload;
  const dayIndex = (date: string) => Math.round((Date.parse(date) - Date.parse(weekStart)) / DAY_MS);
  const personIds = new Set(payload.people.map((p) => p.id));
  const blocked = new Map<string, Set<number>>([...personIds].map((id) => [id, new Set<number>()]));
  const block = (id: string, from: number, to: number) => {
    for (let q = Math.floor(from + 1e-6); q < to - 1e-6; q += 1) blocked.get(id)?.add(q);
  };
  for (const h of payload.holidays) {
    const day = dayIndex(h.date) * DAY_QUARTERS;
    for (const id of personIds) block(id, day, day + DAY_QUARTERS);
  }
  for (const a of payload.absences) {
    const day = dayIndex(a.date) * DAY_QUARTERS;
    block(a.personId, day, day + DAY_QUARTERS);
  }
  for (const b of payload.bookedHours) {
    const day = dayIndex(b.date) * DAY_QUARTERS;
    block(b.personId, day, day + Math.min(DAY_QUARTERS, Math.round(b.hours * 4)));
  }
  const firstQuarter = payload.firstSchedulableDayIndex * DAY_QUARTERS;
  const horizon = 5 * DAY_QUARTERS;
  const capacity = (id: string) => {
    let free = 0;
    for (let q = firstQuarter; q < horizon; q += 1) if (!blocked.get(id)!.has(q)) free += 1;
    return free;
  };
  const capacityById = new Map([...personIds].map((id) => [id, capacity(id)]));

  for (const [i, b] of payload.busySlots.entries()) {
    const clash = payload.busySlots.some(
      (o, j) => j < i && o.personId === b.personId && o.date === b.date && b.startSlot < o.endSlot && o.startSlot < b.endSlot,
    );
    const day = dayIndex(b.date) * DAY_QUARTERS;
    const insideFree = [];
    for (let q = b.startSlot * 4; q < b.endSlot * 4; q += 1) insideFree.push(!blocked.get(b.personId)?.has(day + q));
    // El solver real recoloca lo ocupado que no encaja en su horario y puede quedarse sin solución.
    if (clash || insideFree.some((free) => !free)) {
      return {
        assignments: [],
        warnings: [{ taskId: payload.tasks[0]!.id, reason: "El planning no es factible" }],
        unscheduledHours: 0,
      };
    }
    block(b.personId, day + b.startSlot * 4, day + b.endSlot * 4);
  }

  const response: SolverResponse = { assignments: [], warnings: [], unscheduledHours: 0 };
  const chainReady = new Map<string, number>();
  const workOrderPerson = new Map<string, string>();
  const tasks = [...payload.tasks].sort(
    (a, b) => a.order - b.order || (a.workOrderSequence ?? 0) - (b.workOrderSequence ?? 0),
  );
  for (const task of tasks) {
    const chain = task.lampElementId ?? task.lampId;
    const candidates = [...payload.people]
      .sort((a, b) => a.iniciales.localeCompare(b.iniciales))
      .filter((p) => p.naveId === task.naveId && [...p.primary, ...p.fallback].includes(task.process))
      .map((p) => p.id);
    const required = task.requiredWorkers ?? 1;
    const owner = task.ownerPersonId && personIds.has(task.ownerPersonId) ? task.ownerPersonId : undefined;
    const pool = owner
      ? [owner]
      : task.workOrderId && workOrderPerson.has(task.workOrderId)
        ? [workOrderPerson.get(task.workOrderId)!]
        : candidates;
    const workers = pool.filter((id) => capacityById.get(id)! > 0).slice(0, required);
    if (workers.length < required) {
      response.warnings.push({ taskId: task.id, reason: `${SOLVER_NO_CANDIDATE_PREFIX} sin capacidad` });
      continue;
    }
    if (required === 1 && task.workOrderId) workOrderPerson.set(task.workOrderId, workers[0]!);

    let left = Math.round(task.pendingHours * 4);
    const taken: number[] = [];
    const from = Math.max(firstQuarter, chainReady.get(chain) ?? 0, productiveQuarter(task.minWeekQuarter ?? 0));
    for (let q = from; q < horizon && left > 0; q += 1) {
      if (workers.some((id) => blocked.get(id)!.has(q))) continue;
      taken.push(q);
      left -= 1;
    }
    for (let i = 0; i < taken.length; ) {
      let j = i + 1;
      while (j < taken.length && taken[j] === taken[j - 1]! + 1 && taken[j]! % DAY_QUARTERS !== 0) j += 1;
      const start = taken[i]! % DAY_QUARTERS;
      for (const personId of workers) {
        block(personId, taken[i]!, taken[j - 1]! + 1);
        response.assignments.push({
          taskId: task.id,
          personId,
          date: isoDay(weekStart, Math.floor(taken[i]! / DAY_QUARTERS)),
          startSlot: start / 4,
          endSlot: (start + j - i) / 4,
          hours: (j - i) / 4,
          process: task.process,
          isAfternoon: start >= 24,
        });
      }
      i = j;
    }
    chainReady.set(chain, left > 0 ? horizon : (taken.at(-1) ?? from - 1) + 1);
    if (left > 0) {
      response.unscheduledHours += left / 4;
      response.warnings.push({ taskId: task.id, reason: `Quedan ${(left / 4).toFixed(2)}h sin asignar` });
    }
  }
  return response;
}

const realFetch = globalThis.fetch;

/** Solver falso en la frontera HTTP. Devuelve lo que se le ha ido pidiendo (una entrada por llamada). */
export function useGreedySolver(
  alter: (
    response: SolverResponse,
    call: number,
  ) => SolverResponse | Response | Promise<SolverResponse | Response> = (r) => r,
): SolveRequestPayload[] {
  const requests: SolveRequestPayload[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).endsWith("/solve")) return realFetch(input, init);
    const payload = JSON.parse(String(init!.body)) as SolveRequestPayload;
    requests.push(payload);
    const response = await alter(greedySolve(payload), requests.length);
    return response instanceof Response ? response : Response.json(response);
  });
  return requests;
}
