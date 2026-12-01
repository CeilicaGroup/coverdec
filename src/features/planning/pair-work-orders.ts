import { childLogger } from "@/lib/logger";
import type { SolverInput } from "./engine/solver-types";
import type { EngineAssignment, EngineResult, EngineTask } from "./engine/types";
import { availableQuarters } from "./person-availability";

const log = childLogger({ module: "planning.pair-work-orders" });

const EPS = 1e-6;

/** OT con dos operarios elegidos: el apoyo hace las mismas franjas que el responsable. */
export interface WorkOrderPair {
  workOrderId: string;
  responsibleId: string;
  supportId: string;
}

type PlacedSlot = Pick<EngineAssignment, "taskId" | "personId" | "date" | "startSlot" | "endSlot">;

/** Las tareas de la OT que el solver da solo al responsable (las de varios operarios las reparte él). */
function pairTasks(tasks: EngineTask[], pair: WorkOrderPair): EngineTask[] {
  return tasks.filter(
    (t) =>
      t.workOrderId === pair.workOrderId &&
      (t.requiredWorkers ?? 1) <= 1 &&
      t.ownerPersonId === pair.responsibleId,
  );
}

function overlaps(a: PlacedSlot, b: PlacedSlot): boolean {
  return (
    a.personId === b.personId &&
    a.date.getTime() === b.date.getTime() &&
    a.startSlot < b.endSlot - EPS &&
    b.startSlot < a.endSlot - EPS
  );
}

/** Franjas que le tocarán al apoyo de cada OT (copia de las del responsable) y si chocan con otras suyas. */
export function planSupportSlots(
  assignments: EngineAssignment[],
  tasks: EngineTask[],
  pairs: WorkOrderPair[],
): Array<{ pair: WorkOrderPair; slots: PlacedSlot[]; collides: boolean }> {
  const planned = pairs.map((pair) => {
    const taskIds = new Set(pairTasks(tasks, pair).map((t) => t.id));
    const slots = assignments
      .filter((a) => taskIds.has(a.taskId) && a.personId === pair.responsibleId)
      .map(
        (a): PlacedSlot => ({
          taskId: a.taskId,
          personId: pair.supportId,
          date: a.date,
          startSlot: a.startSlot,
          endSlot: a.endSlot,
        }),
      );
    return { pair, taskIds, slots };
  });
  return planned.map(({ pair, taskIds, slots }, i) => {
    // Sus franjas en estas mismas tareas no estorban: son las que se van a igualar.
    const others = [
      ...assignments.filter((a) => a.personId === pair.supportId && !taskIds.has(a.taskId)),
      ...planned.flatMap((other, j) => (j === i ? [] : other.slots)),
    ];
    return { pair, slots, collides: slots.some((slot) => others.some((o) => overlaps(slot, o))) };
  });
}

/** ¿Tienen los dos hueco común esta semana para lo pendiente de la OT? */
function canWorkTogether(input: SolverInput, pair: WorkOrderPair): boolean {
  const tasks = pairTasks(input.tasks, pair);
  const people = [pair.responsibleId, pair.supportId];
  if (tasks.length === 0) return false;
  if (!people.every((id) => input.people.some((p) => p.id === id && p.naveId === tasks[0]!.naveId))) {
    return false;
  }
  let quarters = 0;
  for (let day = 0; day < (input.horizonDays ?? 5); day += 1) {
    const date = input.weekStart.getTime() + day * 24 * 60 * 60 * 1000;
    const [free, other] = people.map((id) =>
      availableQuarters(input, id, day).filter(
        (slot) =>
          !input.busySlots.some(
            (b) =>
              b.personId === id &&
              b.date.getTime() === date &&
              slot >= b.startSlot - EPS &&
              slot < b.endSlot - EPS,
          ),
      ),
    );
    quarters += free!.filter((slot) => other!.includes(slot)).length;
  }
  return quarters / 4 >= tasks.reduce((sum, t) => sum + t.pendingHours, 0) - EPS;
}

/**
 * Pide al solver que coloque a los dos a la vez con lo que ya sabe hacer (tareas de dos operarios,
 * como las chapas). Solo pueden ser ellos porque el proceso de esas tareas pasa a ser uno propio de
 * la OT que únicamente tienen los dos.
 */
export function reservePairs(input: SolverInput, pairs: WorkOrderPair[]): SolverInput {
  const codeByTask = new Map<string, string>();
  const codesByPerson = new Map<string, Set<string>>();
  const waitHoursByCode = new Map<string, number>();
  for (const pair of pairs) {
    for (const task of pairTasks(input.tasks, pair)) {
      const code = `${task.process}#${pair.workOrderId}`;
      codeByTask.set(task.id, code);
      waitHoursByCode.set(code, input.processes.find((p) => p.code === task.process)?.waitHours ?? 0);
      for (const id of [pair.responsibleId, pair.supportId]) {
        codesByPerson.set(id, (codesByPerson.get(id) ?? new Set()).add(code));
      }
    }
  }
  return {
    ...input,
    processes: [
      ...input.processes,
      ...[...waitHoursByCode].map(([code, waitHours]) => ({ code, waitHours })),
    ],
    people: input.people.map((p) => ({ ...p, primary: [...p.primary, ...(codesByPerson.get(p.id) ?? [])] })),
    tasks: input.tasks.map((t) => {
      const process = codeByTask.get(t.id);
      return process ? { ...t, process, requiredWorkers: 2, ownerPersonId: null } : t;
    }),
  };
}

/**
 * Resuelve la semana. Si el apoyo de alguna OT de dos quedaría en dos sitios a la vez, la vuelve a
 * resolver reservando a los dos y se queda con el segundo resultado solo si evita choques sin dejar
 * más horas sin colocar.
 */
export async function solveWithPairs(
  input: SolverInput,
  pairs: WorkOrderPair[],
  solve: (input: SolverInput) => Promise<EngineResult>,
): Promise<{ result: EngineResult; tasks: EngineTask[] }> {
  const first = { result: await solve(input), tasks: input.tasks };
  const collisions = (r: EngineResult, tasks: EngineTask[]) =>
    planSupportSlots(r.assignments, tasks, pairs).filter((p) => p.collides).length;
  const before = collisions(first.result, first.tasks);
  const reservable = pairs.filter((pair) => canWorkTogether(input, pair));
  if (before === 0 || reservable.length === 0) return first;

  const reserved = reservePairs(input, reservable);
  let second: EngineResult;
  try {
    second = await solve(reserved);
  } catch (err) {
    log.warn({ err, pairs: reservable }, "second solve reserving work order pairs failed");
    return first;
  }
  if (
    second.unscheduledHours > first.result.unscheduledHours + EPS ||
    collisions(second, reserved.tasks) >= before
  ) {
    return first;
  }
  const processByTask = new Map(input.tasks.map((t) => [t.id, t.process]));
  return {
    result: {
      ...second,
      assignments: second.assignments.map((a) => ({
        ...a,
        process: processByTask.get(a.taskId) ?? a.process,
      })),
    },
    tasks: reserved.tasks,
  };
}
