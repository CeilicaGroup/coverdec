import { PlanningStatus, type PlanningAssignment } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { getMondayOf } from "@/lib/week";
import { todayPlanningDate } from "@/features/work-orders/plan-executor-changes";
import { computePlanFromBounds, type HorizonDays, type PlanFrom } from "./plan-from";
import { coverageOfRows } from "./planning-coverage";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Qué se regenera y qué no al generar una semana, con un único «ahora» para todo el proceso. */
export interface ReplanScope {
  /** Instante real de la generación (fichajes abiertos). */
  now: Date;
  /** Día de planning de hoy en Madrid. */
  today: Date;
  /** Se borran y se vuelven a calcular las filas no manuales de esta semana desde esta fecha. */
  cut: Date;
  /** Filas de esta semana que no se tocan: lo anterior al corte y lo manual. */
  kept: PlanningAssignment[];
  /** Filas de esta semana que se sustituyen. */
  replaced: PlanningAssignment[];
  /** Filas de otras semanas que no se van a borrar. */
  outside: PlanningAssignment[];
  /** Horas ya cubiertas de hoy en adelante por `kept` y `outside`. */
  coveredHoursByTask: Map<string, number>;
}

export function partitionWeekRows<T extends { date: Date; isOverride: boolean }>(
  rows: T[],
  cut: Date,
): { kept: T[]; replaced: T[] } {
  const isKept = (row: T) => row.isOverride || row.date.getTime() < cut.getTime();
  return { kept: rows.filter(isKept), replaced: rows.filter((row) => !isKept(row)) };
}

export async function loadReplanScope(args: {
  naveIds: string[];
  weekStart: Date;
  horizonDays: HorizonDays;
  planFrom?: PlanFrom;
  planFromAt?: Date;
  /** Los borradores posteriores se van a borrar: no cuentan. */
  clearFutureDrafts?: boolean;
  now?: Date;
}): Promise<ReplanScope> {
  const now = args.now ?? new Date();
  const weekStart = getMondayOf(args.weekStart);
  const { firstSchedulableDayIndex } = computePlanFromBounds(
    weekStart,
    args.planFrom ?? "WEEK_START",
    args.planFromAt ?? now,
    args.horizonDays,
  );
  const cut = new Date(weekStart.getTime() + firstSchedulableDayIndex * DAY_MS);

  const rows = await prisma.planningAssignment.findMany({
    where: {
      planning: {
        naveId: { in: args.naveIds },
        ...(args.clearFutureDrafts
          ? { OR: [{ weekStart: { lte: weekStart } }, { status: PlanningStatus.PUBLISHED }] }
          : {}),
      },
    },
    include: { planning: { select: { weekStart: true } } },
    orderBy: [{ date: "asc" }, { endSlot: "asc" }],
  });
  const thisWeek: PlanningAssignment[] = [];
  const outside: PlanningAssignment[] = [];
  for (const { planning, ...row } of rows) {
    (planning.weekStart.getTime() === weekStart.getTime() ? thisWeek : outside).push(row);
  }
  const { kept, replaced } = partitionWeekRows(thisWeek, cut);

  return {
    now,
    today: todayPlanningDate(now),
    cut,
    kept,
    replaced,
    outside,
    coveredHoursByTask: await coverageOfRows([...outside, ...kept], now),
  };
}
