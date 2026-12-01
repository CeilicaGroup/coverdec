import type { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { todayPlanningDate } from "@/features/work-orders/plan-executor-changes";
import { madridDateIso, madridDayBounds } from "@/features/attendance/madrid-time";
import { getMondayOf } from "@/lib/week";
import { planningStatusFilter, type PlanningViewMode } from "@/features/planning/planning-visibility";
import { loadDoneHoursByTaskIds } from "@/features/time-tracking/task-hours-derived";

export interface CoverageRow {
  taskId: string;
  date: Date;
  startSlot: number;
  endSlot: number;
  hours: number;
}

/**
 * Horas de cada tarea que ya cubre el planning. Solo cuenta lo que aún no ha pasado (`today` en
 * adelante): lo vencido vuelve a estar pendiente y solo lo descuentan los fichajes o completarla.
 * - Un tramo que hacen dos operarios a la vez cuenta una vez.
 * - Lo de hoy cubre lo que falta por fichar hoy: max(0, plan de hoy − fichado hoy).
 */
export function coveredHoursByTask(
  rows: CoverageRow[],
  today: Date,
  doneTodayByTask: Map<string, number> = new Map(),
): Map<string, number> {
  const todayMs = today.getTime();
  const seen = new Set<string>();
  const plannedToday = new Map<string, number>();
  const covered = new Map<string, number>();
  const add = (map: Map<string, number>, taskId: string, hours: number) =>
    map.set(taskId, (map.get(taskId) ?? 0) + hours);

  for (const row of rows) {
    const dateMs = row.date.getTime();
    if (dateMs < todayMs) continue;
    const key = `${row.taskId}|${dateMs}|${row.startSlot}|${row.endSlot}`;
    if (seen.has(key)) continue;
    seen.add(key);
    add(dateMs === todayMs ? plannedToday : covered, row.taskId, row.hours);
  }
  for (const [taskId, planned] of plannedToday) {
    add(covered, taskId, Math.max(0, planned - (doneTodayByTask.get(taskId) ?? 0)));
  }
  return covered;
}

/** Cobertura de unas filas ya cargadas, descontando lo fichado hoy. */
export async function coverageOfRows(
  rows: CoverageRow[],
  now: Date = new Date(),
): Promise<Map<string, number>> {
  const today = todayPlanningDate(now);
  const todayTaskIds = new Set(
    rows.filter((r) => r.date.getTime() === today.getTime()).map((r) => r.taskId),
  );
  const doneToday = await loadDoneHoursByTaskIds(
    prisma,
    [...todayTaskIds],
    now,
    madridDayBounds(madridDateIso(now)).start,
  );
  return coveredHoursByTask(rows, today, doneToday);
}

/** Cobertura de las filas de hoy en adelante que cumplan `where`, más las `extraRows` ya cargadas. */
export async function loadCoveredHoursByTask(args: {
  where: Prisma.PlanningAssignmentWhereInput;
  extraRows?: CoverageRow[];
  now?: Date;
}): Promise<Map<string, number>> {
  const now = args.now ?? new Date();
  const rows = await prisma.planningAssignment.findMany({
    where: { AND: [args.where, { date: { gte: todayPlanningDate(now) } }] },
    select: { taskId: true, date: true, startSlot: true, endSlot: true, hours: true },
  });
  return coverageOfRows([...rows, ...(args.extraRows ?? [])], now);
}

/** Horas por tarea que cubre el planning de hoy en adelante. */
export interface PlanningCoverage {
  /** En semanas anteriores a la que se ve. */
  prior: Map<string, number>;
  /** En la semana que se ve. */
  week: Map<string, number>;
  /** En cualquier semana. */
  total: Map<string, number>;
}

/**
 * Cobertura para las pantallas: todas las semanas con el mismo criterio («+ borrador» y rol).
 * `weekRows` son las franjas visibles de la semana que se ve.
 */
export async function loadPlanningCoverage(args: {
  naveScope: string[] | null;
  weekStart: Date;
  viewMode: PlanningViewMode;
  weekRows: CoverageRow[];
}): Promise<PlanningCoverage> {
  const planning = {
    ...(args.naveScope ? { naveId: { in: args.naveScope } } : {}),
    ...planningStatusFilter(args.viewMode),
  };
  const monday = getMondayOf(args.weekStart);
  const [prior, week, total] = await Promise.all([
    loadCoveredHoursByTask({ where: { planning: { ...planning, weekStart: { lt: monday } } } }),
    coverageOfRows(args.weekRows),
    loadCoveredHoursByTask({
      where: { planning: { ...planning, weekStart: { not: monday } } },
      extraRows: args.weekRows,
    }),
  ]);
  return { prior, week, total };
}
