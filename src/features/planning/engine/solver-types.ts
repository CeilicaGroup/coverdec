import { z } from "zod";
import type { PlanningWeights } from "@/features/planning/policy-schema";
import type { PlanFrom } from "@/features/planning/plan-from";
import type {
  EngineBookedHours,
  EngineBusySlot,
  EngineFixedAssignment,
  EngineInput,
  EngineResult,
} from "./types";
import type {
  PersonScheduleDayInput,
  PersonScheduleOverrideInput,
} from "./slots/person-schedule";

export interface DeferredPlanningTask {
  taskId: string;
  hours: number;
}

/** Pendiente que se queda fuera del solver esta semana y por qué. */
export interface BlockedPlanningTask extends DeferredPlanningTask {
  /** «manual»: espera al responsable elegido; «unstaffed»: nadie puede hacerla esta semana. */
  cause: "manual" | "unstaffed";
  reason: string;
}

export interface WorkOrderPipelineEdge {
  predecessorWorkOrderId: string;
  successorWorkOrderId: string;
  minCompletedHours: number;
}

export interface SolverInput extends EngineInput {
  weights: PlanningWeights;
  weeklyByPerson: Map<string, PersonScheduleDayInput[]>;
  overridesByPerson: Map<string, PersonScheduleOverrideInput[]>;
  previousHours?: Map<string, number>;
  firstSchedulableDayIndex: number;
  firstSchedulableWeekQuarter?: number;
  fixedAssignments: EngineFixedAssignment[];
  bookedHours: EngineBookedHours[];
  busySlots: EngineBusySlot[];
  planFrom?: PlanFrom;
  /** Tareas que no pueden empezar en esta semana (secado / cadena). */
  deferredTasks?: DeferredPlanningTask[];
  /** Horas mínimas de OT predecesora antes de que pueda empezar la sucesora. */
  workOrderPipelines?: WorkOrderPipelineEdge[];
  /** 6 si el sábado de esta semana se trabaja (capacidad solo por overrides); si no, 5. */
  horizonDays?: 5 | 6;
}

const processCodeSchema = z.string();

export type SolveRequestPayload = {
  weekStart: string;
  processes: {
    code: string;
    waitHours: number;
  }[];
  people: SolverInput["people"];
  tasks: {
    id: string;
    projectId: string;
    projectPriority: number;
    deadlineCurveExponent: number;
    overduePenaltyMultiplier: number;
    projectDeliveryDate: string | null;
    lampId: string;
    lampElementId?: string | null;
    order: number;
    process: string;
    pendingHours: number;
    rawPendingHours?: number;
    naveId: string;
    minWeekQuarter?: number;
    canFragment?: boolean;
    requiredWorkers?: number;
    ownerPersonId?: string | null;
    workOrderId?: string | null;
    workOrderSequence?: number | null;
  }[];
  absences: {
    personId: string;
    date: string;
    hours: number;
    blockStartMinutes?: number | null;
    blockEndMinutes?: number | null;
  }[];
  holidays: { date: string }[];
  weights: SolverInput["weights"];
  schedules: {
    personId: string;
    weekly: PersonScheduleDayInput[];
    overrides: { date: string; windows: { startMinutes: number; endMinutes: number }[] }[];
  }[];
  previousHours: { key: string; quarters: number }[];
  firstSchedulableDayIndex: number;
  firstSchedulableWeekQuarter?: number;
  /** Solo se envía en semanas con sábado laborable (el solver asume 5). */
  horizonDays?: 6;
  fixedAssignments: {
    taskId: string;
    personId: string;
    date: string;
    startSlot: number;
    endSlot: number;
    hours: number;
    process: string;
  }[];
  bookedHours: { personId: string; date: string; hours: number }[];
  busySlots: {
    personId: string;
    date: string;
    startSlot: number;
    endSlot: number;
    hours: number;
  }[];
  workOrderPipelines?: {
    predecessorWorkOrderId: string;
    successorWorkOrderId: string;
    minCompletedHours: number;
  }[];
};

const solveResponseSchema = z.object({
  assignments: z.array(
    z.object({
      taskId: z.string(),
      personId: z.string(),
      date: z.string(),
      startSlot: z.number(),
      endSlot: z.number(),
      hours: z.number(),
      process: processCodeSchema,
      isAfternoon: z.boolean(),
    }),
  ),
  warnings: z.array(
    z.object({
      taskId: z.string(),
      reason: z.string(),
    }),
  ),
  unscheduledHours: z.number(),
});

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Resumen legible del POST /solve para logs (sin repetir schedules completos). */
export function summarizeSolverRequest(payload: SolveRequestPayload) {
  const pendingByProcess: Record<string, number> = {};
  for (const t of payload.tasks) {
    pendingByProcess[t.process] =
      (pendingByProcess[t.process] ?? 0) + t.pendingHours;
  }

  const bookedByPersonDay: Record<string, number> = {};
  for (const b of payload.bookedHours) {
    const key = `${b.personId}|${b.date}`;
    bookedByPersonDay[key] = (bookedByPersonDay[key] ?? 0) + b.hours;
  }

  return {
    weekStart: payload.weekStart,
    firstSchedulableDayIndex: payload.firstSchedulableDayIndex,
    firstSchedulableWeekQuarter: payload.firstSchedulableWeekQuarter ?? null,
    horizonDays: payload.horizonDays ?? 5,
    taskCount: payload.tasks.length,
    totalPendingHours: Math.round(
      payload.tasks.reduce((a, t) => a + t.pendingHours, 0) * 100,
    ) / 100,
    pendingByProcess,
    people: payload.people.map((p) => ({
      id: p.id,
      iniciales: p.iniciales,
      primary: p.primary,
      fallback: p.fallback,
      capacityHours: p.capacityHours,
    })),
    fixedAssignmentCount: payload.fixedAssignments.length,
    fixedHours:
      Math.round(
        payload.fixedAssignments.reduce((a, f) => a + f.hours, 0) * 100,
      ) / 100,
    bookedHoursTotal:
      Math.round(payload.bookedHours.reduce((a, b) => a + b.hours, 0) * 100) /
      100,
    bookedByPersonDay,
    previousHoursCount: payload.previousHours.length,
    busySlotCount: payload.busySlots.length,
    absenceCount: payload.absences.length,
    holidayCount: payload.holidays.length,
    weights: payload.weights,
    tasks: payload.tasks.map((t) => ({
      id: t.id,
      lampId: t.lampId,
      process: t.process,
      order: t.order,
      pendingHours: t.pendingHours,
      naveId: t.naveId,
      minWeekQuarter: t.minWeekQuarter ?? 0,
    })),
    fixedAssignments: payload.fixedAssignments,
    bookedHours: payload.bookedHours,
  };
}

export function serializeSolverInput(input: SolverInput): SolveRequestPayload {
  const schedules = [...input.weeklyByPerson.entries()].map(
    ([personId, weekly]) => ({
      personId,
      weekly,
      overrides: (input.overridesByPerson.get(personId) ?? []).map((o) => ({
        date: toIsoDate(o.date),
        windows: o.windows,
      })),
    }),
  );

  for (const [personId, overrides] of input.overridesByPerson.entries()) {
    if (input.weeklyByPerson.has(personId)) continue;
    schedules.push({
      personId,
      weekly: [],
      overrides: overrides.map((o) => ({
        date: toIsoDate(o.date),
        windows: o.windows,
      })),
    });
  }

  // Garantizar que todos los trabajadores tienen entrada en schedules aunque
  // no tengan workWindows ni overrides configurados en BD.
  const scheduledIds = new Set(schedules.map((s) => s.personId));
  for (const person of input.people) {
    if (!scheduledIds.has(person.id)) {
      schedules.push({ personId: person.id, weekly: [], overrides: [] });
    }
  }

  const previousHours: { key: string; quarters: number }[] = [];
  if (input.previousHours) {
    for (const [key, hours] of input.previousHours.entries()) {
      previousHours.push({
        key,
        quarters: Math.round(hours * 4),
      });
    }
  }

  return {
    weekStart: toIsoDate(input.weekStart),
    processes: input.processes.map((p) => ({
      code: p.code,
      waitHours: p.waitHours,
    })),
    people: input.people,
    tasks: input.tasks.map((t) => {
      const base = {
        id: t.id,
        projectId: t.projectId,
        projectPriority: t.projectPriority,
        deadlineCurveExponent: t.deadlineCurveExponent,
        overduePenaltyMultiplier: t.overduePenaltyMultiplier,
        projectDeliveryDate: t.projectDeliveryDate
          ? t.projectDeliveryDate.toISOString()
          : null,
        lampId: t.lampId,
        order: t.order,
        process: t.process,
        pendingHours: t.pendingHours,
        naveId: t.naveId,
      };
      return {
        ...base,
        ...(t.lampElementId ? { lampElementId: t.lampElementId } : {}),
        ...(t.rawPendingHours != null && t.rawPendingHours !== t.pendingHours
          ? { rawPendingHours: t.rawPendingHours }
          : {}),
        ...(t.minWeekQuarter && t.minWeekQuarter > 0
          ? { minWeekQuarter: t.minWeekQuarter }
          : {}),
        ...(t.canFragment === false ? { canFragment: false } : {}),
        ...(t.requiredWorkers && t.requiredWorkers > 1
          ? { requiredWorkers: t.requiredWorkers }
          : {}),
        // Owner-pinning would collapse the candidate pool to 1 person, making
        // a requiredWorkers>1 task infeasible — always re-offer the full pool.
        ...(t.ownerPersonId && (t.requiredWorkers ?? 1) <= 1
          ? { ownerPersonId: t.ownerPersonId }
          : {}),
        ...(t.workOrderId ? { workOrderId: t.workOrderId } : {}),
        ...(t.workOrderSequence != null ? { workOrderSequence: t.workOrderSequence } : {}),
      };
    }),
    absences: input.absences.map((a) => ({
      personId: a.personId,
      date: toIsoDate(a.date),
      hours: a.hours,
      blockStartMinutes: a.blockStartMinutes ?? null,
      blockEndMinutes: a.blockEndMinutes ?? null,
    })),
    holidays: input.holidays.map((h) => ({ date: toIsoDate(h.date) })),
    weights: input.weights,
    schedules,
    previousHours,
    firstSchedulableDayIndex: input.firstSchedulableDayIndex,
    ...(input.firstSchedulableWeekQuarter != null
      ? { firstSchedulableWeekQuarter: input.firstSchedulableWeekQuarter }
      : {}),
    ...(input.horizonDays === 6 ? { horizonDays: 6 as const } : {}),
    fixedAssignments: input.fixedAssignments.map((f) => ({
      taskId: f.taskId,
      personId: f.personId,
      date: toIsoDate(f.date),
      startSlot: f.startSlot,
      endSlot: f.endSlot,
      hours: f.hours,
      process: f.process,
    })),
    bookedHours: input.bookedHours.map((b) => ({
      personId: b.personId,
      date: toIsoDate(b.date),
      hours: b.hours,
    })),
    busySlots: input.busySlots.map((b) => ({
      personId: b.personId,
      date: toIsoDate(b.date),
      startSlot: b.startSlot,
      endSlot: b.endSlot,
      hours: b.hours,
    })),
    ...(input.workOrderPipelines && input.workOrderPipelines.length > 0
      ? {
          workOrderPipelines: input.workOrderPipelines.map((edge) => ({
            predecessorWorkOrderId: edge.predecessorWorkOrderId,
            successorWorkOrderId: edge.successorWorkOrderId,
            minCompletedHours: edge.minCompletedHours,
          })),
        }
      : {}),
  };
}

function parseUtcDate(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

export function parseSolverResponse(
  raw: z.infer<typeof solveResponseSchema>,
): EngineResult {
  return {
    assignments: raw.assignments.map((a) => ({
      taskId: a.taskId,
      personId: a.personId,
      date: parseUtcDate(a.date),
      startSlot: a.startSlot,
      endSlot: a.endSlot,
      hours: a.hours,
      process: a.process,
      isAfternoon: a.isAfternoon,
    })),
    warnings: raw.warnings,
    unscheduledHours: raw.unscheduledHours,
  };
}

export { solveResponseSchema };

export class SolverUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolverUnavailableError";
  }
}

export class SolverInfeasibleError extends Error {
  readonly warnings: { taskId: string; reason: string }[];

  constructor(
    message: string,
    warnings: { taskId: string; reason: string }[] = [],
  ) {
    super(message);
    this.name = "SolverInfeasibleError";
    this.warnings = warnings;
  }
}

/** Solver warnings with this prefix must abort planning (no operator / no slots). */
export const SOLVER_NO_CANDIDATE_PREFIX = "NO_CANDIDATE:";

export function isNoCandidateWarning(reason: string): boolean {
  return reason.startsWith(SOLVER_NO_CANDIDATE_PREFIX);
}

export function stripNoCandidatePrefix(reason: string): string {
  if (!isNoCandidateWarning(reason)) return reason;
  return reason.slice(SOLVER_NO_CANDIDATE_PREFIX.length).trim();
}

export function formatNoCandidateWarning(taskId: string, reason: string): string {
  const detail = stripNoCandidatePrefix(reason);
  return `Tarea ${taskId}: ${detail}`;
}
