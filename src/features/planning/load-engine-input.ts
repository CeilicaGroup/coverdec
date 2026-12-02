import {
  absenceOverlapPrismaFilter,
  expandAbsenceToEngineDays,
} from "@/features/people/absence-model";
import { personNaveId } from "@/features/people/person-naves";
import { prisma } from "@/lib/db";
import { MANUAL_ESTIMATION_PROCESS } from "@/lib/manual-lamp";
import { ProjectApprovalStatus, TaskSystemKind } from "@/generated/prisma";
import { isLampEligibleForPlanning } from "@/lib/project-approval";
import { utcDayStart } from "@/lib/holidays";
import type { PlanningWeights } from "@/features/planning/policy-schema";
import { getPlanningWeights } from "@/features/planning/queries";
import { projectStrategyToWeights } from "@/features/planning/policy-schema";
import {
  computePlanFromBounds,
  type HorizonDays,
  relaxFirstSchedulableDayForChain,
  type PlanFrom,
} from "@/features/planning/plan-from";
import {
  buildLastAssignmentEndByTaskId,
  computeMinWeekQuarterByTaskId,
} from "@/features/planning/prior-week-planning";
import { isSameUtcDay, isoWeek, toUtcDay } from "@/lib/week";
import {
  defaultWeeklyTemplate,
  minutesToProductiveQuarters,
} from "./engine/slots/person-schedule";
import type {
  PersonScheduleDayInput,
  PersonScheduleOverrideInput,
} from "./engine/slots/person-schedule";
import type { BlockedPlanningTask, SolverInput } from "./engine/solver-types";
import { unstaffedReason } from "./unstaffed-tasks";
import type { WorkOrderPair } from "./pair-work-orders";
import { clipBusySlots, freeHoursInWeek } from "./person-availability";
import type { ReplanScope } from "./replan-scope";
import { taskChainKey } from "./task-chain-key";
import { computeWorkOrderPipelines } from "./work-order-pipeline";
import type {
  EngineAbsence,
  EngineBookedHours,
  EngineHoliday,
  EnginePerson,
  EngineProcessDef,
  EngineTask,
} from "./engine/types";
import { resolveTimeEntryHours } from "@/features/time-tracking/entry-hours";
import {
  computeTaskPlanningTotals,
  loadDoneHoursByTaskIds,
  loadDoneHoursByTaskPerson,
} from "@/features/time-tracking/task-hours-derived";
import {
  effectivePendingHours,
  isTaskClosedForPlanning,
} from "./task-planning-status";
import { openWorkOrderFields } from "@/features/work-orders/planning";
import { chooseOwners } from "@/features/work-orders/choose-owners";

export { effectivePendingHours } from "./task-planning-status";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Lun–sáb: el sábado solo tiene filas en semanas con sábado laborable. */
const MAX_WEEK_DAYS = 6;

/** Operarios elegidos a mano de cada OT abierta; el primero es el responsable. */
async function loadExecutorsByWorkOrderId(
  tasks: { workOrderId: string | null; workOrder: { status: string } | null }[],
): Promise<Map<string, string[]>> {
  const workOrderIds = [
    ...new Set(
      tasks
        .filter((t) => t.workOrderId && t.workOrder?.status === "OPEN")
        .map((t) => t.workOrderId!),
    ),
  ];
  const byWorkOrder = new Map<string, string[]>();
  if (workOrderIds.length === 0) return byWorkOrder;
  const rows = await prisma.workOrderExecutor.findMany({
    where: { workOrderId: { in: workOrderIds } },
    orderBy: { position: "asc" },
    select: { workOrderId: true, personId: true },
  });
  for (const r of rows) {
    byWorkOrder.set(r.workOrderId, [...(byWorkOrder.get(r.workOrderId) ?? []), r.personId]);
  }
  return byWorkOrder;
}

function isTaskHalfDone(task: {
  pendingToPlanHours: number;
  remainingWorkHours: number;
  estimatedHours: number;
  isCompleted: boolean;
}): boolean {
  return (
    !isTaskClosedForPlanning(task) &&
    task.pendingToPlanHours > 0 &&
    task.remainingWorkHours > task.pendingToPlanHours
  );
}

export function roundUpToPlanningQuarterHours(hours: number): number {
  if (hours <= 1e-6) return 0;
  return Math.ceil(hours * 4 - 1e-9) / 4;
}

export function buildPreviousHoursFromAssignments(
  assignments: { taskId: string; personId: string; date: Date; hours: number }[],
  weekStart: Date,
  excludeTaskIds?: Set<string>,
): Map<string, number> {
  const week = toUtcDay(weekStart);
  const days = Array.from({ length: MAX_WEEK_DAYS }, (_, i) =>
    new Date(week.getTime() + i * DAY_MS),
  );
  const previousHours = new Map<string, number>();
  for (const a of assignments) {
    if (excludeTaskIds?.has(a.taskId)) continue;
    const dayIdx = days.findIndex((d) => isSameUtcDay(d, a.date));
    if (dayIdx < 0) continue;
    const key = `${a.taskId}|${a.personId}|${dayIdx}`;
    previousHours.set(key, (previousHours.get(key) ?? 0) + a.hours);
  }
  return previousHours;
}

function allowedTaskPersonDayKeys(
  tasks: EngineTask[],
  people: EnginePerson[],
): Set<string> {
  const peopleById = new Map(people.map((person) => [person.id, person]));
  const allowed = new Set<string>();
  for (const task of tasks) {
    if (task.ownerPersonId) {
      if (peopleById.has(task.ownerPersonId)) {
        for (let dayIdx = 0; dayIdx < MAX_WEEK_DAYS; dayIdx++) {
          allowed.add(`${task.id}|${task.ownerPersonId}|${dayIdx}`);
        }
      }
      continue;
    }
    for (const person of people) {
      if (person.naveId !== task.naveId) continue;
      if (
        !person.primary.includes(task.process) &&
        !person.fallback.includes(task.process)
      ) {
        continue;
      }
      for (let dayIdx = 0; dayIdx < MAX_WEEK_DAYS; dayIdx++) {
        allowed.add(`${task.id}|${person.id}|${dayIdx}`);
      }
    }
  }
  return allowed;
}

export interface LoadedSolverInput extends SolverInput {
  workOrderNumberById: Map<string, string>;
  naveIdByTaskId: Map<string, string>;
  /** Pendiente que no va al solver: espera a un responsable elegido o nadie puede hacerla. */
  blockedTasks: BlockedPlanningTask[];
  /** Avisos sobre quién hace lo pendiente de cada OT. */
  ownerWarnings: string[];
  /** Tareas con procesos posteriores ya colocados antes de esta semana. */
  overtakenTaskIds: string[];
  /** OT con dos operarios elegidos. */
  workOrderPairs: WorkOrderPair[];
}

export async function loadSolverInput(args: {
  naveIds: string[];
  weekStart: Date;
  weekEnd: Date;
  planFrom?: PlanFrom;
  planFromAt?: Date;
  scope: ReplanScope;
}): Promise<LoadedSolverInput> {
  const naveIds = [...new Set(args.naveIds)];
  if (naveIds.length === 0) {
    throw new Error("loadSolverInput requires at least one nave");
  }
  const isMultiNave = naveIds.length > 1;
  const weekStart = toUtcDay(args.weekStart);
  // weekEnd es el viernes, o el sábado si esa semana hay sábado laborable.
  const horizonDays: HorizonDays =
    Math.round((toUtcDay(args.weekEnd).getTime() - weekStart.getTime()) / DAY_MS) + 1 === 6 ? 6 : 5;
  const { now, today } = args.scope;
  const planFromAt = args.planFromAt ?? now;
  const planFrom = args.planFrom ?? "WEEK_START";
  let { firstSchedulableDayIndex, firstSchedulableWeekQuarter } =
    computePlanFromBounds(weekStart, planFrom, planFromAt, horizonDays);

  const { year, week } = isoWeek(weekStart);

  const [
    processes,
    peopleRaw,
    absencesRaw,
    holidaysRaw,
    weights,
    tasksRawAll,
    timeEntriesRaw,
    crossNaveAssignments,
    planningPoliciesRaw,
  ] = await Promise.all([
    prisma.processDefinition.findMany(),
    prisma.person.findMany({
      where: {
        isActive: true,
        personNaves: { some: { naveId: { in: naveIds } } },
      },
      include: {
        specialties: true,
        workWindows: true,
        scheduleOverrides: { include: { windows: true } },
        personNaves: { select: { naveId: true } },
      },
    }),
    prisma.absence.findMany({
      where: absenceOverlapPrismaFilter(weekStart, args.weekEnd),
    }),
    prisma.holiday.findMany({
      where: {
        AND: [
          { startDate: { lte: args.weekEnd } },
          {
            endDate: {
              gte: new Date(weekStart.getTime() - 14 * DAY_MS),
            },
          },
        ],
      },
    }),
    getPlanningWeights(isMultiNave ? null : naveIds[0]!),
    prisma.task.findMany({
      where: {
        naveId: { in: naveIds },
        project: {
          isActive: true,
          approvalStatus: { not: ProjectApprovalStatus.PENDING_APPROVAL },
        },
        lamp: { isApprovedForPlanning: true },
        OR: [
          { systemKind: null },
          { systemKind: { not: TaskSystemKind.AD_HOC } },
        ],
      },
      include: {
        lamp: { select: { isApprovedForPlanning: true } },
        project: {
          select: {
            id: true,
            deliveryDate: true,
            planningPreset: true,
            planningCostPriority: true,
            planningStability: true,
            planningDeadlineBoost: true,
            approvalStatus: true,
          },
        },
        workOrder: { select: { id: true, status: true, number: true } },
      },
    }),
    prisma.timeEntry.findMany({
      where: {
        startedAt: { gte: weekStart, lte: args.weekEnd },
        user: {
          personId: { not: null },
          person: { personNaves: { some: { naveId: { in: naveIds } } } },
        },
      },
      include: {
        user: { select: { personId: true } },
      },
    }),
    isMultiNave
      ? Promise.resolve([])
      : prisma.planningAssignment.findMany({
        where: {
          planning: {
            naveId: { not: naveIds[0]! },
            year,
            week,
          },
        },
        select: {
          personId: true,
          date: true,
          startSlot: true,
          endSlot: true,
        },
      }),
    prisma.planningPolicy.findMany({
      where: { naveId: { in: naveIds } },
      select: {
        naveId: true,
        deadlineCurveExponent: true,
        overduePenaltyMultiplier: true,
      },
    }),
  ]);

  const tasksRaw = tasksRawAll.filter((task) =>
    isLampEligibleForPlanning(task.lamp.isApprovedForPlanning),
  );

  const policyByNave = new Map(
    planningPoliciesRaw.map((row) => [
      row.naveId,
      {
        deadlineCurveExponent: row.deadlineCurveExponent,
        overduePenaltyMultiplier: row.overduePenaltyMultiplier,
      },
    ]),
  );

  const resolveTaskPolicy = (taskNaveId: string) =>
    policyByNave.get(taskNaveId) ?? {
      deadlineCurveExponent: 2,
      overduePenaltyMultiplier: 2.5,
    };

  const taskIds = tasksRaw.map((task) => task.id);
  const [doneHoursByTask, doneHoursByTaskPerson, executorsByWorkOrder, personLabels] =
    await Promise.all([
      loadDoneHoursByTaskIds(prisma, taskIds, now),
      loadDoneHoursByTaskPerson(prisma, taskIds, now),
      loadExecutorsByWorkOrderId(tasksRaw),
      prisma.person.findMany({ select: { id: true, iniciales: true } }),
    ]);
  const coveredHoursByTask = args.scope.coveredHoursByTask;
  const planningTotalsByTaskId = new Map(
    tasksRaw.map((task) => [
      task.id,
      computeTaskPlanningTotals({
        estimatedHours: task.estimatedHours,
        doneHours: doneHoursByTask.get(task.id) ?? 0,
        priorPlannedHours: coveredHoursByTask.get(task.id) ?? 0,
      }),
    ]),
  );
  const processCanFragment = new Map(processes.map((p) => [p.code, p.canFragment]));
  const halfDoneIds = new Set(
    tasksRaw
      .map((task) => {
        const totals = planningTotalsByTaskId.get(task.id);
        if (!totals) return null;
        return {
          estimatedHours: task.estimatedHours,
          isCompleted: task.isCompleted,
          pendingToPlanHours: totals.pendingToPlanHours,
          remainingWorkHours: totals.remainingWorkHours,
          id: task.id,
        };
      })
      .filter((task): task is NonNullable<typeof task> => task !== null)
      .filter(isTaskHalfDone)
      .map((task) => task.id),
  );

  const holidayDates = new Set<string>();
  for (const h of holidaysRaw) {
    let t = utcDayStart(h.startDate).getTime();
    const endT = utcDayStart(h.endDate).getTime();
    while (t <= endT) {
      holidayDates.add(new Date(t).toISOString().slice(0, 10));
      t += DAY_MS;
    }
  }

  const engineTasksBase = tasksRaw
    .map((t) => ({
      task: {
        ...t,
        pendingToPlanHours:
          planningTotalsByTaskId.get(t.id)?.pendingToPlanHours ?? 0,
        remainingWorkHours:
          planningTotalsByTaskId.get(t.id)?.remainingWorkHours ?? 0,
      },
      pending: effectivePendingHours(
        {
          estimatedHours: t.estimatedHours,
          isCompleted: t.isCompleted,
          pendingToPlanHours:
            planningTotalsByTaskId.get(t.id)?.pendingToPlanHours ?? 0,
          remainingWorkHours:
            planningTotalsByTaskId.get(t.id)?.remainingWorkHours ?? 0,
        },
        {
        priorPlannedHours: coveredHoursByTask.get(t.id) ?? 0,
        },
      ),
    }))
    .filter(({ pending }) => pending > 0)
    .map(({ task: t, pending }) => {
      const projectWeights = projectStrategyToWeights({
        preset: t.project.planningPreset,
        costPriority: t.project.planningCostPriority,
        stability: t.project.planningStability,
        deadlineBoost: t.project.planningDeadlineBoost,
      });
      const taskPolicy = resolveTaskPolicy(t.naveId);
      return {
      id: t.id,
      projectId: t.projectId,
      projectPriority: Math.round((projectWeights.wPriority / 5) * 100),
      deadlineCurveExponent: taskPolicy.deadlineCurveExponent,
      overduePenaltyMultiplier: taskPolicy.overduePenaltyMultiplier,
      projectDeliveryDate: t.project.deliveryDate ?? null,
      lampId: t.lampId,
      lampElementId: t.lampElementId ?? null,
      order: t.order,
      process: t.process,
      pendingHours: pending,
      naveId: t.naveId,
      canFragment: processCanFragment.get(t.process) ?? true,
      requiredWorkers: t.requiredWorkers,
      ...openWorkOrderFields(t),
      };
    });

  const engineTaskIds = new Set(engineTasksBase.map((t) => t.id));
  const completedIds = new Set(tasksRaw.filter((t) => t.isCompleted).map((t) => t.id));
  // Una tarea completada antes de su plan ya no hace esperar a las siguientes.
  const priorEnds = buildLastAssignmentEndByTaskId(
    [...args.scope.outside, ...args.scope.kept].filter(
      (row) => !(completedIds.has(row.taskId) && row.date.getTime() > today.getTime()),
    ),
  );
  const { minByTask: minWeekQuarterByTask, deferredPastHorizon } =
    computeMinWeekQuarterByTaskId({
      weekStart,
      horizonDays,
      tasks: tasksRaw.map((task) => ({
        id: task.id,
        lampId: task.lampId,
        lampElementId: task.lampElementId,
        order: task.order,
        process: task.process,
        estimatedHours: task.estimatedHours,
        // Completada no le queda nada, aunque se ficharan menos horas: hace esperar a la siguiente.
        pendingToPlanHours: task.isCompleted
          ? 0
          : (planningTotalsByTaskId.get(task.id)?.pendingToPlanHours ?? 0),
        remainingWorkHours:
          planningTotalsByTaskId.get(task.id)?.remainingWorkHours ?? 0,
      })),
      engineTaskIds,
      priorEnds,
      waitHoursByProcess: new Map(
        processes.map((p) => [p.code, p.waitHours]),
      ),
      holidayDates,
    });

  ({ firstSchedulableDayIndex, firstSchedulableWeekQuarter } =
    relaxFirstSchedulableDayForChain(
      firstSchedulableDayIndex,
      firstSchedulableWeekQuarter,
      minWeekQuarterByTask.values(),
      args.scope.kept.length > 0 || weekStart.getTime() <= today.getTime()
        ? firstSchedulableDayIndex
        : 0,
    ));

  const bookedByKey = new Map<string, number>();
  for (const e of timeEntriesRaw) {
    const personId = e.user.personId;
    if (!personId) continue;
    const dayKey = toUtcDay(e.startedAt).toISOString().slice(0, 10);
    const key = `${personId}|${dayKey}`;
    const hours = resolveTimeEntryHours(e, now);
    bookedByKey.set(key, (bookedByKey.get(key) ?? 0) + hours);
  }

  const bookedHours: EngineBookedHours[] = [];
  for (const [key, hours] of bookedByKey) {
    if (hours <= 0) continue;
    const [personId, dateIso] = key.split("|");
    bookedHours.push({
      personId: personId!,
      date: new Date(`${dateIso}T00:00:00.000Z`),
      hours,
    });
  }

  const weeklyByPerson = new Map<string, PersonScheduleDayInput[]>();
  const overridesByPerson = new Map<string, PersonScheduleOverrideInput[]>();

  for (const p of peopleRaw) {
    if (p.workWindows.length > 0) {
      const byDay = new Map<number, PersonScheduleDayInput["windows"]>();
      for (const w of p.workWindows) {
        const list = byDay.get(w.dayOfWeek) ?? [];
        list.push({ startMinutes: w.startMinutes, endMinutes: w.endMinutes });
        byDay.set(w.dayOfWeek, list);
      }
      weeklyByPerson.set(
        p.id,
        [...byDay.entries()].map(([dayOfWeek, windows]) => ({
          dayOfWeek,
          windows: windows.sort((a, b) => a.startMinutes - b.startMinutes),
        })),
      );
    } else {
      weeklyByPerson.set(p.id, defaultWeeklyTemplate());
    }
    if (p.scheduleOverrides.length > 0) {
      overridesByPerson.set(
        p.id,
        p.scheduleOverrides.map((o) => ({
          date: o.date,
          windows: o.windows.map((w) => ({
            startMinutes: w.startMinutes,
            endMinutes: w.endMinutes,
          })),
        })),
      );
    }
  }

  const enginePeople: EnginePerson[] = peopleRaw.flatMap((p) => {
    const personNave = personNaveId(p);
    if (!personNave) return [];
    const weekly = weeklyByPerson.get(p.id) ?? defaultWeeklyTemplate();
    const totalHours = weekly.reduce(
      (acc, day) => acc + minutesToProductiveQuarters(day.windows) / 4,
      0,
    );
    const capacityHours = totalHours > 0 ? totalHours / 5 : 8;
    return [{
      id: p.id,
      iniciales: p.iniciales,
      naveId: personNave,
      primary: p.specialties.filter((s) => s.isPrimary).map((s) => s.process),
      fallback: p.specialties
        .filter((s) => !s.isPrimary)
        .map((s) => s.process),
      capacityHours,
      hourlyRate: Number(p.hourlyRate),
      overtimeHourlyRate: Number(p.overtimeHourlyRate),
    }];
  });

  const processDefs: EngineProcessDef[] = processes.map((p) => ({
    code: p.code,
    waitHours: p.waitHours,
  }));

  const peopleById = new Map(peopleRaw.map((p) => [p.id, p]));
  const engineAbsences: EngineAbsence[] = [];
  for (const a of absencesRaw) {
    const person = peopleById.get(a.personId);
    engineAbsences.push(
      ...expandAbsenceToEngineDays(
        {
          personId: a.personId,
          date: a.date,
          endDate: a.endDate,
          hours: a.hours,
          blockStartMinutes: a.blockStartMinutes,
          blockEndMinutes: a.blockEndMinutes,
        },
        person?.workWindows ?? [],
        weekStart,
        args.weekEnd,
      ),
    );
  }

  const engineHolidays: EngineHoliday[] = [];
  const seenHolidayDays = new Set<string>();
  for (const h of holidaysRaw) {
    let t = utcDayStart(h.startDate).getTime();
    const endT = utcDayStart(h.endDate).getTime();
    const ws = weekStart.getTime();
    const we = utcDayStart(args.weekEnd).getTime();
    while (t <= endT) {
      if (t >= ws && t <= we) {
        const key = new Date(t).toISOString().slice(0, 10);
        if (!seenHolidayDays.has(key)) {
          seenHolidayDays.add(key);
          engineHolidays.push({ date: new Date(t) });
        }
      }
      t += DAY_MS;
    }
  }

  const weekSchedule = {
    weekStart,
    weeklyByPerson,
    overridesByPerson,
    absences: engineAbsences,
    holidays: engineHolidays,
    bookedHours,
    firstSchedulableDayIndex,
    firstSchedulableWeekQuarter,
    horizonDays,
  };
  const personById = new Map(enginePeople.map((p) => [p.id, p]));
  const busySlots = clipBusySlots(
    [...crossNaveAssignments, ...args.scope.kept].filter((a) => personById.has(a.personId)),
    weekSchedule,
  );

  const hasRoom = (personId: string) => freeHoursInWeek({ ...weekSchedule, busySlots }, personId) > 0;
  const labelById = new Map(personLabels.map((p) => [p.id, p.iniciales]));
  const { ownerByTask, blockedTaskIds, warnings: ownerWarnings } = chooseOwners({
    tasks: tasksRaw,
    pendingTaskIds: engineTaskIds,
    manualOwnerByWorkOrder: new Map(
      [...executorsByWorkOrder].map(([workOrderId, ids]) => [workOrderId, ids[0]!]),
    ),
    doneHoursByTaskPerson,
    plannedRows: [...args.scope.outside, ...args.scope.kept, ...args.scope.replaced],
    today,
    isAvailable: (personId, naveId) =>
      personById.get(personId)?.naveId === naveId && hasRoom(personId),
    hasSpecialty: (personId, process) => {
      const person = personById.get(personId);
      return (
        // Presupuestos por horas: los hace cualquiera de la nave, como en el solver.
        process === MANUAL_ESTIMATION_PROCESS ||
        (person != null && [...person.primary, ...person.fallback].includes(process))
      );
    },
    labelOf: (personId) => labelById.get(personId) ?? personId,
  });

  // Sin nadie posible esta semana el solver no devuelve nada: se quita y queda sin asignar.
  const unstaffed = new Map<string, string>();
  for (const t of engineTasksBase) {
    if (blockedTaskIds.has(t.id) || deferredPastHorizon.has(t.id)) continue;
    if (t.requiredWorkers <= 1 && ownerByTask.has(t.id)) continue; // chooseOwners ya miró que pueda
    const reason = unstaffedReason(t, enginePeople, hasRoom, (id) => labelById.get(id) ?? id);
    if (reason) unstaffed.set(t.id, reason);
  }

  // Lo bloqueado retiene también los procesos siguientes de su cadena.
  const firstBlocked = new Map<string, (typeof engineTasksBase)[number]>();
  for (const t of engineTasksBase) {
    if (!blockedTaskIds.has(t.id) && !unstaffed.has(t.id)) continue;
    const chain = taskChainKey(t);
    if (t.order < (firstBlocked.get(chain)?.order ?? Infinity)) firstBlocked.set(chain, t);
  }
  const isBlocked = (t: (typeof engineTasksBase)[number]) =>
    blockedTaskIds.has(t.id) ||
    unstaffed.has(t.id) ||
    t.order > (firstBlocked.get(taskChainKey(t))?.order ?? Infinity);
  const blockedTasks: BlockedPlanningTask[] = engineTasksBase.filter(isBlocked).map((t) => {
    const hours = t.pendingHours;
    const own = unstaffed.get(t.id);
    if (own) return { taskId: t.id, hours, cause: "unstaffed", reason: own };
    const first = firstBlocked.get(taskChainKey(t));
    return blockedTaskIds.has(t.id) || !first || !unstaffed.has(first.id)
      ? {
          taskId: t.id,
          hours,
          cause: "manual",
          reason: `${hours.toFixed(1)}h sin planificar (espera al responsable elegido a mano de su OT o de un proceso anterior)`,
        }
      : {
          taskId: t.id,
          hours,
          cause: "unstaffed",
          reason: "sin asignar: espera a un proceso anterior que no tiene operario disponible",
        };
  });

  const engineTasks: EngineTask[] = engineTasksBase
    .filter((t) => !deferredPastHorizon.has(t.id) && !isBlocked(t))
    .map((t) => {
      const minWeekQuarter = minWeekQuarterByTask.get(t.id);
      return {
        ...t,
        pendingHours: roundUpToPlanningQuarterHours(t.pendingHours),
        rawPendingHours: t.pendingHours,
        // Owner-pinning would collapse the candidate pool to 1 person, making
        // a requiredWorkers>1 task infeasible: chooseOwners never pins those.
        ownerPersonId: ownerByTask.get(t.id) ?? null,
        ...(minWeekQuarter !== undefined ? { minWeekQuarter } : {}),
      };
    });

  // Semana futura con un proceso vencido y otro posterior de su cadena ya colocado antes de ella.
  const upcomingBeforeWeek = new Set(
    args.scope.outside
      .filter((r) => r.date.getTime() >= today.getTime() && r.date.getTime() < weekStart.getTime())
      .map((r) => r.taskId),
  );
  const lastUpcomingOrder = new Map<string, number>();
  for (const t of tasksRaw) {
    if (t.isCompleted || !upcomingBeforeWeek.has(t.id)) continue;
    const chain = taskChainKey(t);
    lastUpcomingOrder.set(chain, Math.max(lastUpcomingOrder.get(chain) ?? -Infinity, t.order));
  }
  const overtakenTaskIds = engineTasks
    .filter((t) => t.order < (lastUpcomingOrder.get(taskChainKey(t)) ?? -Infinity))
    .map((t) => t.id);

  const deferredTasks = engineTasksBase
    .filter((t) => deferredPastHorizon.has(t.id) && !isBlocked(t))
    .map((t) => ({ taskId: t.id, hours: t.pendingHours }));

  const waitHoursByProcess = new Map(
    processes.map((process) => [process.code, process.waitHours]),
  );
  const workOrderPipelines = computeWorkOrderPipelines(
    tasksRaw.map((task) => ({
      id: task.id,
      lampId: task.lampId,
      lampElementId: task.lampElementId,
      order: task.order,
      process: task.process,
      pendingHours: roundUpToPlanningQuarterHours(
        effectivePendingHours(
          {
            estimatedHours: task.estimatedHours,
            isCompleted: task.isCompleted,
            pendingToPlanHours:
              planningTotalsByTaskId.get(task.id)?.pendingToPlanHours ?? 0,
            remainingWorkHours:
              planningTotalsByTaskId.get(task.id)?.remainingWorkHours ?? 0,
          },
          {
            priorPlannedHours: coveredHoursByTask.get(task.id) ?? 0,
          },
        ),
      ),
      isCompleted: task.isCompleted,
      workOrderId: task.workOrderId,
      workOrderSequence: task.workOrderSequence,
    })),
    waitHoursByProcess,
  ).map((edge) => ({
    ...edge,
    minCompletedHours: roundUpToPlanningQuarterHours(edge.minCompletedHours),
  }));

  const input: SolverInput = {
    weekStart,
    processes: processDefs,
    people: enginePeople,
    tasks: engineTasks,
    absences: engineAbsences,
    holidays: engineHolidays,
    weights,
    weeklyByPerson,
    overridesByPerson,
    firstSchedulableDayIndex,
    firstSchedulableWeekQuarter,
    // Lo que no se regenera se queda en la BD y va como franja ocupada: no pasa por el solver.
    fixedAssignments: [],
    bookedHours,
    busySlots,
    deferredTasks,
    planFrom,
    workOrderPipelines,
    horizonDays,
  };

  if (args.scope.replaced.length > 0) {
    const rawPreviousHours = buildPreviousHoursFromAssignments(
      args.scope.replaced,
      weekStart,
      halfDoneIds,
    );
    const allowedKeys = allowedTaskPersonDayKeys(engineTasks, enginePeople);
    const previousHours = new Map<string, number>();
    for (const [key, hours] of rawPreviousHours.entries()) {
      if (!allowedKeys.has(key)) continue;
      previousHours.set(key, hours);
    }
    input.previousHours = previousHours;
  }

  const workOrderNumberById = new Map<string, string>();
  for (const task of tasksRaw) {
    if (task.workOrderId && task.workOrder?.number) {
      workOrderNumberById.set(task.workOrderId, task.workOrder.number);
    }
  }

  const naveIdByTaskId = new Map(tasksRaw.map((task) => [task.id, task.naveId]));

  return {
    ...input,
    workOrderNumberById,
    naveIdByTaskId,
    blockedTasks,
    ownerWarnings,
    overtakenTaskIds,
    workOrderPairs: [...executorsByWorkOrder].flatMap(([workOrderId, [responsibleId, supportId]]) =>
      responsibleId && supportId ? [{ workOrderId, responsibleId, supportId }] : [],
    ),
  };
}

export type { PlanningWeights };
