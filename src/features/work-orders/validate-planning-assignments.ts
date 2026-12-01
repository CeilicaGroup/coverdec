import type { Prisma } from "@/generated/prisma";
import {
  assertSingleWorkerPerWorkOrder,
  buildTaskWorkerLimitMap,
  buildWorkOrderWorkerLimitMap,
} from "@/features/planning/validate-assignments";
import { todayPlanningDate } from "./plan-executor-changes";

type Tx = Prisma.TransactionClient;

/**
 * Lo que queda por hacer de cada OT lo hace el número de operarios permitido. Lo pasado y lo
 * completado es historia y no cuenta. Se mira día a día: cambiar de persona a mitad de semana
 * (lo que ya estaba, de una; lo regenerado, de otra) es válido.
 */
export async function assertPlanningAssignmentsWorkOrderWorkers(
  tx: Tx,
  planningId: string,
): Promise<void> {
  const rows = await tx.planningAssignment.findMany({
    where: { planningId, date: { gte: todayPlanningDate() }, task: { isCompleted: false } },
    select: {
      taskId: true,
      personId: true,
      date: true,
      isOverride: true,
      task: {
        select: {
          requiredWorkers: true,
          workOrderId: true,
          workOrder: { select: { number: true, status: true } },
        },
      },
    },
  });

  if (rows.length === 0) return;

  const workOrderIdByTaskId = new Map<string, string>();
  const workOrderNumberById = new Map<string, string>();
  const taskById = new Map<string, { id: string; requiredWorkers: number }>();

  for (const row of rows) {
    const { workOrderId, workOrder, requiredWorkers } = row.task;
    taskById.set(row.taskId, { id: row.taskId, requiredWorkers });
    if (!workOrderId || workOrder?.status === "CLOSED") continue;
    workOrderIdByTaskId.set(row.taskId, workOrderId);
    if (workOrder?.number) workOrderNumberById.set(workOrderId, workOrder.number);
  }

  // Only isOverride rows justify a per-task limit above requiredWorkers — a
  // manual "elegir ejecutores de OT" override, not a solver/merge inconsistency.
  const limitByTaskId = buildTaskWorkerLimitMap(
    [...taskById.values()],
    rows
      .filter((r) => r.isOverride)
      .map((r) => ({ taskId: r.taskId, personId: r.personId })),
  );

  for (const date of new Set(rows.map((r) => r.date.getTime()))) {
    assertSingleWorkerPerWorkOrder(
      rows.filter((r) => r.date.getTime() === date),
      workOrderIdByTaskId,
      workOrderNumberById,
      { limitByWorkOrderId: buildWorkOrderWorkerLimitMap(limitByTaskId, workOrderIdByTaskId) },
    );
  }
}
