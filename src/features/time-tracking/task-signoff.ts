import { PlanningStatus, type Prisma } from "@/generated/prisma";
import { todayPlanningDate } from "@/features/work-orders/plan-executor-changes";
import { currentAssigneeIds } from "@/features/time-tracking/current-assignees";

/**
 * Quién da por terminada una tarea cuando la OT tiene dos operarios (WorkOrderExecutor):
 *
 * - Tarea «firman todos» (Task.signoffAll, p. ej. preparación de chapas): firman todos los que la
 *   tienen asignada (los elegidos de la OT y los que la tienen ahora en el planning publicado, ver
 *   currentAssigneeIds); si solo hay una persona, la cierra ella sola. Es independiente de
 *   requiredWorkers. Quien la tuvo y ya no está exigido también firma: no la cierra por los demás.
 *   Cada firma deja de mostrar la tarea en la cola de quien firma; la tarea se cierra de verdad
 *   cuando han firmado todos los operarios de la OT. Las horas de cada uno se suman a la tarea.
 * - Resto de tareas: basta con uno, responsable o apoyo. Al cerrarla deja de salirles a los dos;
 *   las horas de cada uno se conservan.
 */

export type CompletionDecision = "close" | "signoff";

export function resolveCompletion(params: {
  /** La tarea la dan por terminada todos sus operarios (catálogo: «Firman todos»). */
  signoffAll: boolean;
  /** Operarios elegidos a mano para la OT, por orden (el primero es el responsable). */
  executorIds: string[];
  /**
   * Personas que tienen ahora esta tarea en el planning publicado. En las tareas de varios operarios
   * (requiredWorkers > 1) las asigna el planificador, sin pasar por los elegidos de la OT.
   */
  plannedIds?: string[];
  /** Quienes la tuvieron asignada o trabajaron en ella. */
  formerIds?: string[];
  /** Quien completa; null si no es una persona del taller (p. ej. admin sin ficha). */
  personId: string | null;
  /** Quiénes han firmado ya esta tarea, sin contar a `personId`. */
  signedIds: string[];
}): CompletionDecision {
  const { signoffAll, executorIds, plannedIds = [], formerIds = [], personId, signedIds } = params;
  if (!signoffAll) return "close";
  // Firman todos los que la tienen asignada.
  const required = [...new Set([...executorIds, ...plannedIds])];
  if (!personId || (!required.includes(personId) && !formerIds.includes(personId))) return "close";
  const signed = new Set([...signedIds, personId]);
  return required.every((id) => signed.has(id)) ? "close" : "signoff";
}

/** Resultado de dar tareas por terminadas: cuántas solo quedaron firmadas por esta persona. */
export interface CompletionOutcome {
  signedOnly: number;
}

export interface CompletableTask {
  id: string;
  signoffAll: boolean;
  workOrderId: string | null;
}

/**
 * Da por terminadas `tasks` en nombre de `personId`: las cierra, o solo deja la firma de esta
 * persona si faltan otros operarios por firmar (tareas «firman todos»).
 */
export async function completeTasksAsPerson(
  tx: Prisma.TransactionClient,
  tasks: CompletableTask[],
  personId: string | null,
): Promise<CompletionOutcome> {
  if (tasks.length === 0) return { signedOnly: 0 };

  const syncTasks = tasks.filter((t) => t.signoffAll);
  const workOrderIds = [...new Set(syncTasks.map((t) => t.workOrderId).filter((id): id is string => !!id))];
  const executorRows =
    workOrderIds.length === 0
      ? []
      : await tx.workOrderExecutor.findMany({
          where: { workOrderId: { in: workOrderIds } },
          orderBy: { position: "asc" },
          select: { workOrderId: true, personId: true },
        });
  const executorsByOt = new Map<string, string[]>();
  for (const row of executorRows) {
    executorsByOt.set(row.workOrderId, [...(executorsByOt.get(row.workOrderId) ?? []), row.personId]);
  }

  const syncTaskIds = syncTasks.map((t) => t.id);
  const signedRows =
    syncTaskIds.length === 0
      ? []
      : await tx.taskSignoff.findMany({
          where: { taskId: { in: syncTaskIds } },
          select: { taskId: true, personId: true },
        });
  const signedByTask = new Map<string, string[]>();
  for (const row of signedRows) {
    signedByTask.set(row.taskId, [...(signedByTask.get(row.taskId) ?? []), row.personId]);
  }

  const plannedRows =
    syncTaskIds.length === 0
      ? []
      : await tx.planningAssignment.findMany({
          where: {
            taskId: { in: syncTaskIds },
            planning: { status: PlanningStatus.PUBLISHED },
          },
          select: {
            taskId: true,
            personId: true,
            date: true,
            person: { select: { isActive: true } },
            planning: { select: { weekStart: true } },
          },
        });
  const plannedByTask = new Map<string, typeof plannedRows>();
  for (const row of plannedRows) {
    const rows = plannedByTask.get(row.taskId) ?? [];
    rows.push(row);
    plannedByTask.set(row.taskId, rows);
  }
  const inactiveIds = new Set(plannedRows.filter((r) => !r.person.isActive).map((r) => r.personId));

  // Tareas en las que ya ha trabajado quien completa. Si entra como sustituto, la cierra como siempre.
  const [workedRows, substituteRows] =
    syncTaskIds.length === 0 || !personId
      ? [[], []]
      : await Promise.all([
          tx.timeEntry.findMany({
            where: { taskId: { in: syncTaskIds }, user: { personId } },
            select: { taskId: true },
            distinct: ["taskId"],
          }),
          tx.taskParticipant.findMany({
            where: { taskId: { in: syncTaskIds }, personId },
            select: { taskId: true },
          }),
        ]);
  const workedTaskIds = new Set(workedRows.map((r) => r.taskId));
  const substituteTaskIds = new Set(substituteRows.map((r) => r.taskId));

  const toClose: string[] = [];
  const toSign: string[] = [];
  for (const task of tasks) {
    const rows = plannedByTask.get(task.id) ?? [];
    const isFormer =
      !substituteTaskIds.has(task.id) &&
      (workedTaskIds.has(task.id) || rows.some((r) => r.personId === personId));
    const decision = resolveCompletion({
      signoffAll: task.signoffAll,
      executorIds: task.workOrderId ? (executorsByOt.get(task.workOrderId) ?? []) : [],
      plannedIds: [...currentAssigneeIds(rows, todayPlanningDate())].filter((id) => !inactiveIds.has(id)),
      formerIds: personId && isFormer ? [personId] : [],
      personId,
      signedIds: signedByTask.get(task.id) ?? [],
    });
    if (decision === "signoff") toSign.push(task.id);
    else toClose.push(task.id);
  }

  if (toSign.length > 0 && personId) {
    await tx.taskSignoff.createMany({
      data: toSign.map((taskId) => ({ taskId, personId })),
      skipDuplicates: true,
    });
  }
  if (toClose.length > 0) {
    await tx.task.updateMany({ where: { id: { in: toClose } }, data: { isCompleted: true } });
  }
  return { signedOnly: toSign.length };
}

/**
 * Pone en fila a quienes completan, firman o reabren a la vez: bloquea la OT de la tarea (o la tarea,
 * si no tiene OT) hasta el final de la transacción. Va antes de leer qué queda pendiente.
 */
export async function lockTaskForCompletion(tx: Prisma.TransactionClient, taskId: string): Promise<void> {
  const task = await tx.task.findUnique({ where: { id: taskId }, select: { workOrderId: true } });
  if (task?.workOrderId) {
    await tx.$queryRaw`SELECT id FROM "WorkOrder" WHERE id = ${task.workOrderId} FOR UPDATE`;
  } else {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`;
  }
}
