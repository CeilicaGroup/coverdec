import { PlanningStatus, type Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { getMondayOf } from "@/lib/week";
import {
  computeTaskPlanningTotals,
  loadDoneHoursByTaskIds,
} from "@/features/time-tracking/task-hours-derived";
import { loadCoveredHoursByTask } from "@/features/planning/planning-coverage";
import type { PlanningHorizonMode } from "@/features/planning/planning-horizon-schema";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Tope de seguridad para evitar bucles infinitos (~6 meses). */
export const MAX_HORIZON_WEEKS = 26;

export const MONTH_HORIZON_WEEKS = 4;

/** Alineado con UNSCHEDULED_FAIL_THRESHOLD_HOURS en service.ts. */
export const PENDING_DONE_THRESHOLD_HOURS = 0.25;

export interface HorizonProgressInput {
  mode: PlanningHorizonMode;
  anchorWeekStart: Date;
  weeksGenerated: number;
  /** Pendiente global antes de generar la semana actual. */
  totalPendingBeforeHours: number;
  /** Pendiente global tras la última semana generada. */
  totalPendingAfterHours: number;
  /** Pendiente del proyecto objetivo (modo PROJECT). */
  projectPendingBeforeHours: number;
  projectPendingAfterHours: number;
  /** Horas sin colocar en la última semana (aplazadas o sin capacidad). */
  lastWeekOutstandingHours?: number;
}

export interface HorizonProgressResult {
  shouldContinue: boolean;
  stallReason?: "no_progress" | "max_weeks" | "pending_done" | "date_reached";
}

export function addWeeks(weekStart: Date, count: number): Date {
  return new Date(getMondayOf(weekStart).getTime() + count * 7 * DAY_MS);
}

export function weekContainsDate(weekStart: Date, isoDate: string): boolean {
  const monday = getMondayOf(weekStart);
  const friday = new Date(monday.getTime() + 4 * DAY_MS);
  const target = new Date(`${isoDate}T00:00:00.000Z`);
  return target.getTime() >= monday.getTime() && target.getTime() <= friday.getTime();
}

export function isWeekStartPastDate(weekStart: Date, untilIso: string): boolean {
  const monday = getMondayOf(weekStart);
  const untilMonday = getMondayOf(new Date(`${untilIso}T00:00:00.000Z`));
  return monday.getTime() > untilMonday.getTime();
}

export function maxWeeksForMode(mode: PlanningHorizonMode): number {
  switch (mode.kind) {
    case "WEEK":
      return 1;
    case "MONTH":
      return MONTH_HORIZON_WEEKS;
    case "ALL_PROJECTS":
    case "PROJECT":
    case "UNTIL_DATE":
      return MAX_HORIZON_WEEKS;
  }
}

export function isMultiWeekMode(mode: PlanningHorizonMode): boolean {
  return mode.kind !== "WEEK";
}

export function relevantPendingHours(
  mode: PlanningHorizonMode,
  totalPendingHours: number,
  projectPendingHours: number,
): number {
  return mode.kind === "PROJECT" ? projectPendingHours : totalPendingHours;
}

export function shouldContinueHorizon(input: HorizonProgressInput): HorizonProgressResult {
  const {
    mode,
    anchorWeekStart,
    weeksGenerated,
    totalPendingBeforeHours,
    totalPendingAfterHours,
    projectPendingBeforeHours,
    projectPendingAfterHours,
    lastWeekOutstandingHours = 0,
  } = input;
  const maxWeeks = maxWeeksForMode(mode);
  const pendingAfter = relevantPendingHours(
    mode,
    totalPendingAfterHours,
    projectPendingAfterHours,
  );
  const pendingBefore = relevantPendingHours(
    mode,
    totalPendingBeforeHours,
    projectPendingBeforeHours,
  );

  if (weeksGenerated >= maxWeeks) {
    return { shouldContinue: false, stallReason: "max_weeks" };
  }

  if (mode.kind === "WEEK") {
    return { shouldContinue: false };
  }

  if (pendingAfter <= PENDING_DONE_THRESHOLD_HOURS) {
    return { shouldContinue: false, stallReason: "pending_done" };
  }

  if (mode.kind === "UNTIL_DATE") {
    const nextWeekStart = addWeeks(anchorWeekStart, weeksGenerated);
    if (isWeekStartPastDate(nextWeekStart, mode.untilIso)) {
      return { shouldContinue: false, stallReason: "date_reached" };
    }
  }

  if (
    weeksGenerated > 0 &&
    Math.abs(pendingAfter - pendingBefore) < 1e-6 &&
    pendingAfter > PENDING_DONE_THRESHOLD_HOURS &&
    lastWeekOutstandingHours <= PENDING_DONE_THRESHOLD_HOURS
  ) {
    return { shouldContinue: false, stallReason: "no_progress" };
  }

  return { shouldContinue: true };
}

/** Semana sin trabajo planificable: fin natural del horizonte multi-semana. */
export function isHorizonEmptyWeekError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message;
  return (
    msg.includes("No quedan horas por planificar en esta semana") ||
    msg.startsWith("No hay tareas con horas pendientes")
  );
}

export async function hasPublishedFuturePlannings(
  naveId: string,
  fromWeekStart: Date,
): Promise<boolean> {
  const monday = getMondayOf(fromWeekStart);
  const count = await prisma.planning.count({
    where: {
      naveId,
      weekStart: { gt: monday },
      status: PlanningStatus.PUBLISHED,
    },
  });
  return count > 0;
}

export async function clearFutureDraftPlannings(
  naveId: string,
  fromWeekStart: Date,
): Promise<number> {
  const monday = getMondayOf(fromWeekStart);
  const result = await prisma.planning.deleteMany({
    where: {
      naveId,
      weekStart: { gt: monday },
      status: PlanningStatus.DRAFT,
    },
  });
  return result.count;
}

export interface PendingPlanningSnapshot {
  totalPendingHours: number;
  projectPendingHours: Map<string, number>;
}

export async function countPendingPlanningHours(args: {
  naveId: string;
  beforeWeekStart: Date;
  projectId?: string;
  now?: Date;
}): Promise<PendingPlanningSnapshot> {
  const beforeMonday = getMondayOf(args.beforeWeekStart);

  // Misma regla que el motor; los borradores posteriores se van a rehacer.
  const coveredByTask = await loadCoveredHoursByTask({
    where: {
      planning: {
        naveId: args.naveId,
        OR: [
          { weekStart: { lt: beforeMonday } },
          { weekStart: { gt: beforeMonday }, status: PlanningStatus.PUBLISHED },
        ],
      },
    },
    now: args.now,
  });

  const allTasks = await prisma.task.findMany({
    where: {
      naveId: args.naveId,
      project: { isActive: true },
      ...(args.projectId ? { projectId: args.projectId } : {}),
    },
    select: {
      id: true,
      projectId: true,
      estimatedHours: true,
      isCompleted: true,
    },
  });

  const doneHoursByTask = await loadDoneHoursByTaskIds(
    prisma,
    allTasks.map((t) => t.id),
    args.now,
  );

  let totalPendingHours = 0;
  const projectPendingHours = new Map<string, number>();

  for (const task of allTasks) {
    const totals = computeTaskPlanningTotals({
      estimatedHours: task.estimatedHours,
      doneHours: doneHoursByTask.get(task.id) ?? 0,
      priorPlannedHours: coveredByTask.get(task.id) ?? 0,
    });
    if (task.isCompleted || totals.pendingToPlanHours <= PENDING_DONE_THRESHOLD_HOURS) {
      continue;
    }
    totalPendingHours += totals.pendingToPlanHours;
    projectPendingHours.set(
      task.projectId,
      (projectPendingHours.get(task.projectId) ?? 0) + totals.pendingToPlanHours,
    );
  }

  return { totalPendingHours, projectPendingHours };
}

/** Lunes (aaaa-mm-dd) de las semanas publicadas posteriores a `fromWeekStart`. */
export async function listPublishedFutureWeeks(
  naveIds: string[],
  fromWeekStart: Date,
): Promise<string[]> {
  if (naveIds.length === 0) return [];
  const rows = await prisma.planning.findMany({
    where: {
      naveId: { in: naveIds },
      weekStart: { gt: getMondayOf(fromWeekStart) },
      status: PlanningStatus.PUBLISHED,
    },
    select: { weekStart: true },
    distinct: ["weekStart"],
    orderBy: { weekStart: "asc" },
  });
  return rows.map((r) => r.weekStart.toISOString().slice(0, 10));
}

export async function hasPublishedFuturePlanningsAll(
  naveIds: string[],
  fromWeekStart: Date,
): Promise<boolean> {
  if (naveIds.length === 0) return false;
  const monday = getMondayOf(fromWeekStart);
  const count = await prisma.planning.count({
    where: {
      naveId: { in: naveIds },
      weekStart: { gt: monday },
      status: PlanningStatus.PUBLISHED,
    },
  });
  return count > 0;
}

export async function clearFutureDraftPlanningsAll(
  naveIds: string[],
  fromWeekStart: Date,
  db: Prisma.TransactionClient = prisma,
  /** Semanas publicadas que se confirmó rehacer: se borran como los borradores. */
  replacePublishedWeeks: Date[] = [],
): Promise<number> {
  if (naveIds.length === 0) return 0;
  const monday = getMondayOf(fromWeekStart);
  const result = await db.planning.deleteMany({
    where: {
      naveId: { in: naveIds },
      weekStart: { gt: monday },
      OR: [{ status: PlanningStatus.DRAFT }, { weekStart: { in: replacePublishedWeeks } }],
    },
  });
  return result.count;
}

export async function countPendingPlanningHoursAll(args: {
  naveIds: string[];
  beforeWeekStart: Date;
  projectId?: string;
  now?: Date;
}): Promise<PendingPlanningSnapshot> {
  let totalPendingHours = 0;
  const projectPendingHours = new Map<string, number>();

  for (const naveId of args.naveIds) {
    const snapshot = await countPendingPlanningHours({
      naveId,
      beforeWeekStart: args.beforeWeekStart,
      projectId: args.projectId,
      now: args.now,
    });
    totalPendingHours += snapshot.totalPendingHours;
    for (const [projectId, hours] of snapshot.projectPendingHours) {
      projectPendingHours.set(
        projectId,
        (projectPendingHours.get(projectId) ?? 0) + hours,
      );
    }
  }

  return { totalPendingHours, projectPendingHours };
}
