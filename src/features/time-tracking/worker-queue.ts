import type { Prisma, PrismaClient } from "@/generated/prisma";
import { planningStatusFilter, type PlanningViewMode } from "@/features/planning/planning-visibility";
import { productiveTaskSystemKindWhere } from "@/features/planning/productive-task-filter";
import { rangeLabel } from "@/features/planning/engine/slot-format";
import { formatShortDate } from "@/lib/format";

const taskSelect = {
  id: true,
  projectId: true,
  process: true,
  lampId: true,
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
 * Retrasada = sin hacer y con la última asignación visible en una semana pasada. Si se replanifica,
 * manda la asignación nueva: si es de otra persona, deja de salirle a la de antes.
 */
export async function loadWorkerQueue(
  db: PrismaClient,
  params: {
    personId: string | null;
    /** Lunes (UTC) de la semana en curso. */
    monday: Date;
    viewMode: PlanningViewMode;
    /** null = todas las naves. */
    naveScope: string[] | null;
  },
): Promise<WorkerQueueItem[]> {
  const { personId, monday, viewMode, naveScope } = params;
  if (!personId) return [];

  const naveWhere = naveScope !== null ? { naveId: { in: naveScope } } : {};
  const visiblePlanning = { ...planningStatusFilter(viewMode), ...naveWhere };
  const pendingTask = {
    isCompleted: false,
    ...productiveTaskSystemKindWhere(),
    // Chapas: lo que ya firmé deja mi cola aunque el otro operario aún no lo haya firmado.
    signoffs: { none: { personId } },
    project: { isActive: true },
    ...naveWhere,
  } satisfies Prisma.TaskWhereInput;

  const plannings = await db.planning.findMany({
    where: { ...visiblePlanning, weekStart: { gte: monday } },
    select: {
      assignments: {
        where: { personId, task: { isCompleted: false } },
        select: { taskId: true, date: true, startSlot: true, endSlot: true },
        orderBy: [{ date: "asc" }, { startSlot: "asc" }],
      },
    },
  });
  const slotsByTask = new Map<string, PlannedSlot[]>();
  for (const { taskId, ...slot } of plannings.flatMap((p) => p.assignments)) {
    slotsByTask.set(taskId, [...(slotsByTask.get(taskId) ?? []), slot]);
  }
  const assignedIds = [...slotsByTask.keys()];

  const pastPlanning = { ...visiblePlanning, weekStart: { lt: monday } };
  const [assigned, substitute, pastTasks] = await Promise.all([
    assignedIds.length === 0
      ? Promise.resolve([])
      : db.task.findMany({
          where: { ...pendingTask, id: { in: assignedIds }, participants: { none: {} } },
          select: taskSelect,
        }),
    db.task.findMany({
      where: {
        ...pendingTask,
        id: { notIn: assignedIds },
        participants: { some: { personId } },
      },
      select: taskSelect,
    }),
    db.task.findMany({
      where: {
        ...pendingTask,
        participants: { none: {} },
        assignments: {
          some: { personId, planning: pastPlanning },
          none: { planning: { ...visiblePlanning, weekStart: { gte: monday } } },
        },
      },
      select: {
        ...taskSelect,
        assignments: {
          where: { planning: pastPlanning },
          select: {
            personId: true,
            date: true,
            startSlot: true,
            endSlot: true,
            planning: { select: { weekStart: true } },
          },
          orderBy: [{ date: "asc" }, { startSlot: "asc" }],
        },
      },
    }),
  ]);
  const assignedById = new Map(assigned.map((task) => [task.id, task]));

  const overdue = pastTasks
    .map(({ assignments, ...task }) => {
      // Entre semanas pasadas también manda la última en que se planificó.
      const lastWeek = Math.max(...assignments.map((a) => a.planning.weekStart.getTime()));
      const slots = assignments
        .filter((a) => a.personId === personId && a.planning.weekStart.getTime() === lastWeek)
        .map(({ date, startSlot, endSlot }) => ({ date, startSlot, endSlot }));
      return { task, slots, isSubstitute: false, isOverdue: true };
    })
    .filter((item) => item.slots.length > 0)
    .sort(
      (a, b) =>
        a.slots[0]!.date.getTime() - b.slots[0]!.date.getTime() ||
        a.slots[0]!.startSlot - b.slots[0]!.startSlot,
    );

  return [
    ...overdue,
    ...assignedIds.flatMap((id) => {
      const task = assignedById.get(id);
      return task ? [{ task, slots: slotsByTask.get(id) ?? [], isSubstitute: false, isOverdue: false }] : [];
    }),
    ...substitute.map((task) => ({ task, slots: [], isSubstitute: true, isOverdue: false })),
  ];
}
