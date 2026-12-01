import type { Prisma, PrismaClient } from "@/generated/prisma";
import type { DashboardContext } from "@/lib/context";
import { prisma } from "@/lib/db";
import { naveScopeFromContext } from "@/lib/nave-filter";
import { getMondayOf } from "@/lib/week";
import { planningStatusFilter, type PlanningViewMode } from "@/features/planning/planning-visibility";
import { getPlanningViewModeForContext } from "@/features/planning/planning-view-mode-server";
import { productiveTaskSystemKindWhere } from "@/features/planning/productive-task-filter";
import { rangeLabel } from "@/features/planning/engine/slot-format";
import { todayPlanningDate } from "@/features/work-orders/plan-executor-changes";
import { currentAssigneeIds, isPendingFor, requiredSignerIds } from "@/features/time-tracking/current-assignees";
import { formatShortDate } from "@/lib/format";

const taskSelect = {
  id: true,
  projectId: true,
  process: true,
  lampId: true,
  lampElementId: true,
  order: true,
  systemKind: true,
  workOrderId: true,
  estimatedHours: true,
  signoffAll: true,
  project: { select: { id: true, name: true } },
  lamp: {
    select: {
      id: true,
      name: true,
      surfaceM2: true,
      units: true,
      elementType: { select: { id: true } },
    },
  },
  lampElement: {
    select: {
      label: true,
      surfaceM2: true,
      units: true,
      elementType: { select: { id: true } },
    },
  },
  workOrder: { select: { number: true, status: true } },
} satisfies Prisma.TaskSelect;

export interface PlannedSlot {
  date: Date;
  startSlot: number;
  endSlot: number;
}

export interface WorkerQueueItem {
  task: Prisma.TaskGetPayload<{ select: typeof taskSelect }>;
  /** Mis franjas planificadas (vacío si la cubro como sustituto). */
  slots: PlannedSlot[];
  isSubstitute: boolean;
  /** Planificada en una semana pasada, sin hacer y sin replanificar. */
  isOverdue: boolean;
}

/** «lun 08:00–10:00»; con fecha, «lun 23/11/2026 08:00–10:00». */
export function plannedSlotLabel(slot: PlannedSlot, withDate = false): string {
  const weekday = new Intl.DateTimeFormat("es-ES", { weekday: "short", timeZone: "UTC" })
    .format(slot.date)
    .replace(".", "");
  const dayLabel = withDate ? `${weekday} ${formatShortDate(slot.date)}` : weekday;
  return `${dayLabel} ${rangeLabel(slot.startSlot, slot.endSlot)}`;
}

/**
 * Cola de «Mis horas» de una persona, en el orden en que se muestra: retrasadas, lo planificado
 * desde esta semana y lo que cubre como sustituto.
 *
 * Si se replanifica manda la asignación nueva (currentAssigneeIds): si es de otra persona, deja de
 * salirle a la de antes. En «firman todos» le sale a quien tiene que firmarla, aunque no tenga franja
 * (requiredSignerIds), hasta que firma; si ya han firmado todos, vuelve a salirles para cerrarla.
 * Retrasada = sin hacer y con la última asignación visible en una semana pasada.
 */
export async function loadWorkerQueue(
  db: PrismaClient,
  params: {
    personId: string | null;
    /** Día de planning de hoy. */
    today: Date;
    viewMode: PlanningViewMode;
    /** null = todas las naves. */
    naveScope: string[] | null;
  },
): Promise<WorkerQueueItem[]> {
  const { personId, today, viewMode, naveScope } = params;
  if (!personId) return [];
  const monday = getMondayOf(today);

  const naveWhere = naveScope !== null ? { naveId: { in: naveScope } } : {};
  const statusWhere = planningStatusFilter(viewMode) ?? {};
  const visiblePlanning = { ...statusWhere, ...naveWhere };
  const pendingTask = {
    isCompleted: false,
    ...productiveTaskSystemKindWhere(),
    project: { isActive: true },
    ...naveWhere,
  } satisfies Prisma.TaskWhereInput;

  const [planned, substitute] = await Promise.all([
    db.task.findMany({
      where: {
        ...pendingTask,
        participants: { none: {} },
        AND: [
          {
            OR: [
              { assignments: { some: { personId, planning: visiblePlanning } } },
              {
                signoffAll: true,
                assignments: { some: { planning: statusWhere } },
                OR: [
                  { assignments: { some: { personId, planning: statusWhere } } },
                  { workOrder: { executors: { some: { personId } } } },
                ],
              },
            ],
          },
        ],
      },
      select: {
        ...taskSelect,
        signoffs: { select: { personId: true } },
        workOrder: {
          select: {
            ...taskSelect.workOrder.select,
            executors: { select: { personId: true, person: { select: { isActive: true } } } },
          },
        },
        assignments: {
          where: { planning: statusWhere },
          select: {
            personId: true,
            person: { select: { isActive: true } },
            date: true,
            startSlot: true,
            endSlot: true,
            planning: { select: { weekStart: true, naveId: true } },
          },
          orderBy: [{ date: "asc" }, { startSlot: "asc" }],
        },
      },
    }),
    db.task.findMany({
      where: {
        ...pendingTask,
        assignments: { none: { personId, planning: { ...visiblePlanning, weekStart: { gte: monday } } } },
        participants: { some: { personId } },
        // Lo que ya firmé deja mi cola aunque el otro operario aún no lo haya firmado.
        signoffs: { none: { personId } },
      },
      select: taskSelect,
    }),
  ]);

  const mine = planned.flatMap(({ assignments: allRows, signoffs, workOrder, ...rest }) => {
    // Como al firmar, en «firman todos» cuentan las filas de cualquier nave.
    const assignments = rest.signoffAll
      ? allRows
      : allRows.filter((a) => naveScope === null || naveScope.includes(a.planning.naveId));
    const isMine = rest.signoffAll
      ? isPendingFor(
          personId,
          requiredSignerIds(assignments, workOrder?.executors ?? [], today),
          signoffs.map((s) => s.personId),
        )
      : currentAssigneeIds(assignments, today).has(personId) && !signoffs.some((s) => s.personId === personId);
    if (!isMine) return [];
    const task = { ...rest, workOrder: workOrder && { number: workOrder.number, status: workOrder.status } };
    const lastWeek = Math.max(...assignments.map((a) => a.planning.weekStart.getTime()));
    const isOverdue = lastWeek < monday.getTime();
    // De una retrasada, las franjas de su última semana; del resto, las de esta semana en adelante.
    const slotsFrom = isOverdue ? lastWeek : monday.getTime();
    const current = assignments.filter((a) => a.planning.weekStart.getTime() >= slotsFrom);
    const slots = current
      .filter((a) => a.personId === personId)
      .map(({ date, startSlot, endSlot }) => ({ date, startSlot, endSlot }));
    // Sin franja propia (elegida a mano para firmar), se ordena por la de la tarea.
    const first = slots[0] ?? current[0];
    const item = { task, slots, isSubstitute: false, isOverdue };
    return [{ item, date: first?.date.getTime() ?? 0, startSlot: first?.startSlot ?? 0 }];
  });
  // Por franja, así que las retrasadas quedan siempre delante.
  mine.sort((a, b) => a.date - b.date || a.startSlot - b.startSlot);

  return [
    ...mine.map(({ item }) => item),
    ...substitute.map((task) => ({ task, slots: [], isSubstitute: true, isOverdue: false })),
  ];
}

/** La cola que ve en «Mis horas» quien ha entrado. */
export async function loadWorkerQueueForContext(ctx: DashboardContext): Promise<WorkerQueueItem[]> {
  return loadWorkerQueue(prisma, {
    personId: ctx.personId,
    today: todayPlanningDate(),
    viewMode: await getPlanningViewModeForContext(ctx),
    naveScope: naveScopeFromContext(ctx),
  });
}
