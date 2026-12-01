import type { EngineTask } from "@/features/planning/engine/types";

interface WorkOrderTaskRef {
  id: string;
  workOrderId?: string | null;
  workOrderSequence?: number | null;
  workOrder?: { number?: string; status?: string } | null;
}

function tasksByOpenWorkOrder<T extends WorkOrderTaskRef>(tasks: T[]): Map<string, T[]> {
  const byWorkOrder = new Map<string, T[]>();
  for (const task of tasks) {
    if (!task.workOrderId) continue;
    if (task.workOrder?.status === "CLOSED") continue;
    const list = byWorkOrder.get(task.workOrderId) ?? [];
    list.push(task);
    byWorkOrder.set(task.workOrderId, list);
  }
  for (const group of byWorkOrder.values()) {
    group.sort(
      (a, b) => (a.workOrderSequence ?? 0) - (b.workOrderSequence ?? 0),
    );
  }
  return byWorkOrder;
}

/**
 * Si alguna tarea de la OT ya tiene operario, fijarlo para todas
 * (prioriza la tarea con menor workOrderSequence que tenga operario).
 */
export function propagateWorkOrderOwnerByTaskId(
  tasks: WorkOrderTaskRef[],
  ownerByTask: Map<string, string>,
): Map<string, string> {
  const result = new Map(ownerByTask);

  for (const group of tasksByOpenWorkOrder(tasks).values()) {
    let sharedOwner: string | undefined;
    for (const task of group) {
      const owner = result.get(task.id);
      if (owner) {
        sharedOwner = owner;
        break;
      }
    }
    if (!sharedOwner) continue;
    for (const task of group) {
      result.set(task.id, sharedOwner);
    }
  }

  return result;
}

export function openWorkOrderFields(task: WorkOrderTaskRef): Pick<
  EngineTask,
  "workOrderId" | "workOrderSequence"
> {
  if (!task.workOrderId || task.workOrder?.status !== "OPEN") {
    return { workOrderId: null, workOrderSequence: null };
  }
  return {
    workOrderId: task.workOrderId,
    workOrderSequence: task.workOrderSequence ?? 0,
  };
}

export function buildWorkOrderIdByTaskId(
  tasks: Array<{
    id: string;
    workOrderId?: string | null;
    workOrder?: { status?: string } | null;
  }>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const task of tasks) {
    if (!task.workOrderId) continue;
    if (task.workOrder?.status === "CLOSED") continue;
    map.set(task.id, task.workOrderId);
  }
  return map;
}
