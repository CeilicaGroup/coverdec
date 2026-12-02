/** Aviso de elegido ausente: en varias semanas, lo pendiente pasa a la siguiente. */
export const MANUAL_OWNER_UNAVAILABLE =
  "(elegido a mano) no está disponible esta semana; lo pendiente queda sin planificar.";

export interface OwnerTask {
  id: string;
  process: string;
  naveId: string;
  requiredWorkers: number;
  workOrderId?: string | null;
  workOrder?: { number?: string; status?: string } | null;
}

export interface ChooseOwnersArgs<T extends OwnerTask> {
  /** Todas las tareas, también las completadas: sus horas cuentan para elegir. */
  tasks: T[];
  /** Las que hay que colocar. */
  pendingTaskIds: Set<string>;
  /** Responsable elegido a mano por OT. */
  manualOwnerByWorkOrder: Map<string, string>;
  doneHoursByTaskPerson: Map<string, Map<string, number>>;
  /** Filas de planning (pasadas y futuras). */
  plannedRows: Array<{ taskId: string; personId: string; date: Date; endSlot: number }>;
  today: Date;
  /** Activo, de la nave y con capacidad en lo que se planifica. */
  isAvailable: (personId: string, naveId: string) => boolean;
  hasSpecialty: (personId: string, process: string) => boolean;
  labelOf: (personId: string) => string;
}

export interface ChosenOwners {
  ownerByTask: Map<string, string>;
  /** Tareas cuyo responsable elegido a mano no está disponible: no se colocan con otro. */
  blockedTaskIds: Set<string>;
  warnings: string[];
}

/**
 * Quién hace lo pendiente de cada OT (todas sus tareas las hace la misma persona; las de dos operarios
 * las reparte el solver). Por orden: el elegido a mano; quien más horas lleva en la OT; el último
 * planificado. Salvo el elegido a mano, quien no pueda esa semana cede el sitio al siguiente.
 * Que hayan trabajado varios es historia: se avisa, no impide planificar.
 */
export function chooseOwners<T extends OwnerTask>(args: ChooseOwnersArgs<T>): ChosenOwners {
  const ownerByTask = new Map<string, string>();
  const blockedTaskIds = new Set<string>();
  const warnings: string[] = [];

  const groups = new Map<string, T[]>();
  for (const task of args.tasks) {
    const open = task.workOrderId && task.workOrder?.status !== "CLOSED";
    const key = open ? `ot:${task.workOrderId}` : `task:${task.id}`;
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  const rowsByTask = new Map<string, ChooseOwnersArgs<T>["plannedRows"]>();
  for (const row of args.plannedRows) {
    const list = rowsByTask.get(row.taskId);
    if (list) list.push(row);
    else rowsByTask.set(row.taskId, [row]);
  }

  for (const [key, group] of groups) {
    const pending = group.filter((t) => args.pendingTaskIds.has(t.id) && t.requiredWorkers <= 1);
    if (pending.length === 0) continue;
    const { naveId, workOrderId, workOrder } = pending[0]!;
    const warn = (text: string) => {
      if (key.startsWith("ot:")) warnings.push(`${workOrder?.number ?? `OT ${workOrderId}`}: ${text}`);
    };
    const assign = (personId: string) => {
      for (const task of pending) ownerByTask.set(task.id, personId);
    };

    const manual = key.startsWith("ot:") ? args.manualOwnerByWorkOrder.get(workOrderId!) : undefined;
    if (manual) {
      if (args.isAvailable(manual, naveId)) {
        assign(manual);
      } else {
        for (const task of pending) blockedTaskIds.add(task.id);
        warn(`${args.labelOf(manual)} ${MANUAL_OWNER_UNAVAILABLE}`);
      }
      continue;
    }

    const hoursByPerson = new Map<string, number>();
    for (const task of group) {
      for (const [personId, hours] of args.doneHoursByTaskPerson.get(task.id) ?? []) {
        hoursByPerson.set(personId, (hoursByPerson.get(personId) ?? 0) + hours);
      }
    }
    const worked = [...hoursByPerson].sort((a, b) => b[1] - a[1]).map(([personId]) => personId);
    const rows = group
      .flatMap((task) => rowsByTask.get(task.id) ?? [])
      .sort((a, b) => b.date.getTime() - a.date.getTime() || b.endSlot - a.endSlot);
    const ranking = [...new Set([...worked, ...rows.map((r) => r.personId)])];
    if (ranking.length === 0) continue;

    const eligible = (personId: string) =>
      args.isAvailable(personId, naveId) && pending.every((t) => args.hasSpecialty(personId, t.process));
    const chosen = ranking.find(eligible);
    if (chosen) assign(chosen);

    const first = args.labelOf(ranking[0]!);
    if (!chosen) {
      warn(`${first} no puede esta semana; lo pendiente lo hará otro operario.`);
    } else if (chosen !== ranking[0]) {
      warn(`${first} no puede esta semana; lo pendiente pasa a ${args.labelOf(chosen)}.`);
    } else {
      const upcoming = rows.filter((r) => r.date.getTime() >= args.today.getTime()).map((r) => r.personId);
      const involved = [...new Set([...worked, ...upcoming])];
      if (involved.length > 1) {
        warn(`han trabajado o están planificados varios operarios (${involved.map(args.labelOf).join(", ")}); lo pendiente va a ${first}.`);
      }
    }
  }

  return { ownerByTask, blockedTaskIds, warnings };
}
