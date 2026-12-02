import { PlanningStatus, TaskSystemKind, WorkOrderStatus, type Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { getMondayOf } from "@/lib/week";
import { todayPlanningDate } from "@/features/work-orders/plan-executor-changes";
import { computePlanFromBounds, type HorizonDays, type PlanFrom } from "./plan-from";
import { coverageOfRows } from "./planning-coverage";

const DAY_MS = 24 * 60 * 60 * 1000;

const rowSelect = {
  id: true,
  taskId: true,
  personId: true,
  date: true,
  startSlot: true,
  endSlot: true,
  hours: true,
} as const;

export type ScopeRow = Prisma.PlanningAssignmentGetPayload<{ select: typeof rowSelect }>;

/** Qué se regenera y qué no al generar una semana, con un único «ahora» para todo el proceso. */
export interface ReplanScope {
  /** Instante real de la generación (fichajes abiertos). */
  now: Date;
  /** Día de planning de hoy en Madrid. */
  today: Date;
  /** Se borran y se vuelven a calcular las filas no manuales de esta semana desde esta fecha. */
  cut: Date;
  /** Filas de esta semana que no se tocan: lo anterior al corte y lo manual. */
  kept: ScopeRow[];
  /** Filas de esta semana que se sustituyen. */
  replaced: ScopeRow[];
  /** Filas de otras semanas que no se van a borrar. */
  outside: ScopeRow[];
  /** Horas ya cubiertas de hoy en adelante por `kept` y `outside`. */
  coveredHoursByTask: Map<string, number>;
  /** Foto de la semana al empezar (`assertWeekUnchanged`). */
  weekState: string;
}

/**
 * Manual de verdad: una imprevista u otro override. Las franjas de una OT con operarios elegidos también
 * van marcadas como override, pero la elección vive en WorkOrderExecutor y se vuelve a aplicar al generar.
 */
export function isManualRow(row: {
  isOverride: boolean;
  task: { systemKind: TaskSystemKind | null; workOrder: { _count: { executors: number } } | null };
}): boolean {
  if (!row.isOverride) return false;
  return row.task.systemKind === TaskSystemKind.AD_HOC || !row.task.workOrder?._count.executors;
}

export function partitionWeekRows<T extends { date: Date; isManual: boolean }>(
  rows: T[],
  cut: Date,
): { kept: T[]; replaced: T[] } {
  const isKept = (row: T) => row.isManual || row.date.getTime() < cut.getTime();
  return { kept: rows.filter(isKept), replaced: rows.filter((row) => !isKept(row)) };
}

function affectedPlannings(args: {
  naveIds: string[];
  weekStart: Date;
  clearFutureDrafts?: boolean;
}): Prisma.PlanningWhereInput {
  return {
    naveId: { in: args.naveIds },
    weekStart: args.clearFutureDrafts ? { gte: args.weekStart } : args.weekStart,
  };
}

/**
 * Foto de lo que se va a reescribir (plannings de la semana y borradores que se borran): si al guardar
 * no es la misma, alguien lo ha cambiado mientras se calculaba.
 */
async function readWeekState(
  db: Prisma.TransactionClient,
  args: { naveIds: string[]; weekStart: Date; clearFutureDrafts?: boolean },
): Promise<string> {
  const plannings = await db.planning.findMany({
    where: affectedPlannings(args),
    select: {
      id: true,
      status: true,
      assignments: { select: { id: true, isOverride: true }, orderBy: { id: "asc" } },
    },
    orderBy: { id: "asc" },
  });
  return JSON.stringify(plannings);
}

/** Primera lectura de la transacción de escritura: bloquea los plannings y comprueba que nada ha cambiado. */
export async function assertWeekUnchanged(
  tx: Prisma.TransactionClient,
  args: { naveIds: string[]; weekStart: Date; clearFutureDrafts?: boolean; scope: ReplanScope },
): Promise<void> {
  // Publicar (UPDATE) y añadir franjas (clave ajena) esperan a que esta transacción acabe.
  const ids = (await tx.planning.findMany({ where: affectedPlannings(args), select: { id: true } })).map((p) => p.id);
  await tx.$queryRaw`SELECT "id" FROM "Planning" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR UPDATE`;
  if ((await readWeekState(tx, args)) !== args.scope.weekState) {
    throw new Error("El planning ha cambiado mientras se calculaba. Vuelve a generarlo.");
  }
}

export async function loadReplanScope(args: {
  naveIds: string[];
  weekStart: Date;
  horizonDays: HorizonDays;
  planFrom?: PlanFrom;
  planFromAt?: Date;
  /** Los borradores posteriores se van a borrar: no cuentan. */
  clearFutureDrafts?: boolean;
  /** Semanas publicadas posteriores que también se rehacen: no cuentan. */
  replacePublishedWeeks?: Date[];
  /** Filas de otras semanas que se van a sustituir: no cuentan. */
  excludeRowIds?: string[];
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

  const today = todayPlanningDate(now);
  // Antes que las filas: lo que cambie entre una lectura y la otra también se detecta al guardar.
  const weekState = await readWeekState(prisma, { ...args, weekStart });
  const { _max } = await prisma.processDefinition.aggregate({ _max: { waitHours: true } });
  // De lo ya acabado solo importa lo que aún puede hacer esperar (secado) a esta semana.
  const recent = new Date(
    Math.min(today.getTime(), weekStart.getTime()) - Math.ceil((_max.waitHours ?? 0) / 24 + 1) * DAY_MS,
  );

  const [weekRows, outside] = await Promise.all([
    prisma.planningAssignment.findMany({
      where: { planning: { naveId: { in: args.naveIds }, weekStart } },
      select: {
        ...rowSelect,
        isOverride: true,
        task: {
          select: {
            systemKind: true,
            workOrder: { select: { _count: { select: { executors: true } } } },
          },
        },
      },
    }),
    prisma.planningAssignment.findMany({
      where: {
        planning: {
          naveId: { in: args.naveIds },
          weekStart: { not: weekStart },
          ...(args.clearFutureDrafts
            ? {
                OR: [
                  { weekStart: { lt: weekStart } },
                  {
                    status: PlanningStatus.PUBLISHED,
                    weekStart: { notIn: args.replacePublishedWeeks ?? [] },
                  },
                ],
              }
            : {}),
        },
        id: { notIn: args.excludeRowIds ?? [] },
        OR: [
          { date: { gte: recent } },
          { task: { isCompleted: false } },
          // Quién ha llevado la OT, también en sus tareas completadas.
          { task: { workOrder: { status: WorkOrderStatus.OPEN } } },
        ],
      },
      select: rowSelect,
    }),
  ]);
  const { kept, replaced } = partitionWeekRows(
    weekRows.map((row) => ({ ...row, isManual: isManualRow(row) })),
    cut,
  );

  return {
    now,
    today,
    cut,
    kept,
    replaced,
    outside,
    coveredHoursByTask: await coverageOfRows([...outside, ...kept], now),
    weekState,
  };
}
