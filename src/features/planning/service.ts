import { prisma } from "@/lib/db";
import { childLogger } from "@/lib/logger";
import { runPlanningEngine, SolverInfeasibleError } from "./engine";
import type { PlanFrom } from "@/features/planning/plan-from";
import { loadSolverInput } from "./load-engine-input";
import { isTaskClosedForPlanning } from "./task-planning-status";
import {
  getPriorPlanningAssignments,
  getPriorPlanningAssignmentsForNaves,
  sumPriorPlannedHoursByTaskId,
} from "./prior-week-planning";
import {
  PlanningStatus,
  ProjectApprovalStatus,
  TaskSystemKind,
  type Prisma,
} from "@/generated/prisma";
import { formatPlanningWarningMessages } from "@/features/planning/format-warnings";
import {
  buildUnscheduledPlanningFailure,
  planningErrorFromSolverInfeasible,
} from "@/features/planning/planning-generation-error";
import { hasRegistrosFromWeek } from "@/features/planning/planning-registros";
import { assertNaveSchedulableTasksHaveOpenWorkOrder } from "@/features/work-orders/require-for-planning";
import { assertPlanningAssignmentsWorkOrderWorkers } from "@/features/work-orders/validate-planning-assignments";
import { clearFutureDraftPlanningsAll } from "@/features/planning/planning-horizon";
import { getMondayOf, isoWeek } from "@/lib/week";
import { detectPlanningPublishNotifications } from "@/features/notifications/detectors";
import { emitNotificationTx } from "@/features/notifications/service";
import { loadActiveNaveIdsOrdered } from "@/features/naves/active-naves";
import {
  assertSingleWorkerPerTask,
  assertSingleWorkerPerWorkOrder,
  buildTaskWorkerLimitMap,
  buildWorkOrderWorkerLimitMap,
  findTasksWithMultipleWorkers,
} from "@/features/planning/validate-assignments";
import { buildWorkOrderIdByTaskId } from "@/features/work-orders/planning";
import { applyStoredWorkOrderExecutors } from "@/features/work-orders/apply-work-order-executors";
import { planningHorizonDays } from "./saturday";
import type { EngineAssignment } from "./engine/types";
import {
  filterOverrideAssignments,
  mergeOverrideAssignmentsAfterSolver,
  type OverrideAssignmentSlice,
} from "./planning-override-preserve";
import {
  buildAdHocPlanningAssignmentsForNave,
  buildAdHocPlanningAssignmentsForNaves,
  countSchedulableAdHocTasksForNaves,
  loadAdHocNaveIdByTaskId,
  adHocUnplacedWarnings,
  type UnplacedAdHocHours,
} from "@/features/ad-hoc/schedule-ad-hoc-tasks";

export { hasRegistrosFromWeek } from "@/features/planning/planning-registros";

const log = childLogger({ module: "planning.service" });

const DAY_MS = 24 * 60 * 60 * 1000;

/** DB writes only; CP-SAT solver runs outside the transaction (often 10–60s). */
const PLANNING_WRITE_TX_MS = 30_000;

/** Por debajo de 15 min de hueco sin colocar no bloqueamos el guardado del borrador. */
const UNSCHEDULED_FAIL_THRESHOLD_HOURS = 0.25;

function toOverrideSlice(
  assignment: Pick<
    OverrideAssignmentSlice,
    "taskId" | "personId" | "date" | "startSlot" | "endSlot" | "hours" | "process" | "isAfternoon"
  >,
): OverrideAssignmentSlice {
  return {
    taskId: assignment.taskId,
    personId: assignment.personId,
    date: assignment.date,
    startSlot: assignment.startSlot,
    endSlot: assignment.endSlot,
    hours: assignment.hours,
    process: assignment.process,
    isAfternoon: assignment.isAfternoon,
  };
}

function toOccupiedSlice(
  assignment: Pick<
    EngineAssignment,
    "taskId" | "personId" | "date" | "startSlot" | "endSlot"
  >,
) {
  return {
    taskId: assignment.taskId,
    personId: assignment.personId,
    date: assignment.date,
    startSlot: assignment.startSlot,
    endSlot: assignment.endSlot,
  };
}

async function mergeSolverWithOverridesAndAdHoc(args: {
  naveId?: string;
  naveIds?: string[];
  weekStart: Date;
  firstSchedulableDayIndex: number;
  overrideAssignments: Array<{
    taskId: string;
    personId: string;
    date: Date;
    startSlot: number;
    endSlot: number;
    hours: number;
    process: string;
    isAfternoon: boolean;
  }>;
  solverAssignments: EngineAssignment[];
  tasks: Array<{ id: string; requiredWorkers?: number }>;
  ignoreFutureDrafts?: boolean;
}): Promise<{
  mergedAssignments: EngineAssignment[];
  adHocTaskIds: Set<string>;
  overrideSlices: OverrideAssignmentSlice[];
  adHocSlices: OverrideAssignmentSlice[];
  adHocUnplaced: UnplacedAdHocHours[];
}> {
  const overrideSlices = args.overrideAssignments.map(toOverrideSlice);
  const alreadyPlannedTaskIds = new Set(
    overrideSlices.map((assignment) => assignment.taskId),
  );
  const occupied = [
    ...args.solverAssignments.map(toOccupiedSlice),
    ...overrideSlices,
  ];

  const { slices: adHocSlices, unplaced: adHocUnplaced } = args.naveIds
    ? await buildAdHocPlanningAssignmentsForNaves({
        naveIds: args.naveIds,
        weekStart: args.weekStart,
        firstSchedulableDayIndex: args.firstSchedulableDayIndex,
        occupied,
        alreadyPlannedTaskIds,
        ignoreFutureDrafts: args.ignoreFutureDrafts,
      })
    : await buildAdHocPlanningAssignmentsForNave({
        naveId: args.naveId!,
        weekStart: args.weekStart,
        firstSchedulableDayIndex: args.firstSchedulableDayIndex,
        occupied,
        alreadyPlannedTaskIds,
      });

  const adHocTaskIds = new Set(adHocSlices.map((assignment) => assignment.taskId));
  const limitByTaskId = buildTaskWorkerLimitMap(args.tasks, overrideSlices);

  assertSingleWorkerPerTask(args.solverAssignments, {
    exemptTaskIds: adHocTaskIds,
    limitByTaskId,
  });

  const mergedAssignments = mergeOverrideAssignmentsAfterSolver(
    [...overrideSlices, ...adHocSlices],
    args.solverAssignments,
  );

  assertSingleWorkerPerTask(mergedAssignments, {
    exemptTaskIds: adHocTaskIds,
    limitByTaskId,
  });

  return { mergedAssignments, adHocTaskIds, overrideSlices, adHocSlices, adHocUnplaced };
}

export interface GeneratePlanningArgs {
  naveId: string;
  weekStart: Date;
  replaceDraft?: boolean;
  planFrom?: PlanFrom;
  planFromAt?: Date;
}

export interface GeneratedPlanning {
  planningId: string;
  warnings: string[];
  unscheduledHours: number;
  assignmentsCount: number;
}

export interface NavePlanningResult extends GeneratedPlanning {
  naveId: string;
  naveCodigo: string;
}

export interface GenerateGlobalPlanningResult {
  perNave: NavePlanningResult[];
  warnings: string[];
  unscheduledHours: number;
  assignmentsCount: number;
  planningIds: string[];
}

const EMPTY_SOLVER_RESULT = {
  assignments: [] as EngineAssignment[],
  unscheduledHours: 0,
  warnings: [] as { taskId: string; reason: string }[],
};

async function buildNoSchedulableTasksMessage(args: {
  deferredHours: number;
  priorHours: number;
  naveIds: string[];
}): Promise<string> {
  if (args.deferredHours > 0) {
    return `Hay ${args.deferredHours.toFixed(1)}h pendientes que no pueden empezar en esta semana (tiempos de secado o cadena de procesos). Planifica una semana posterior o revisa el orden de las tareas.`;
  }
  if (args.priorHours > UNSCHEDULED_FAIL_THRESHOLD_HOURS) {
    return "No quedan horas por planificar en esta semana: el trabajo ya está cubierto en borradores de semanas anteriores. Revisa esas semanas en el calendario o deshaz/regenera desde la semana donde empezó el planning.";
  }

  const blockedByApproval = await prisma.task.count({
    where: {
      naveId: { in: args.naveIds },
      isCompleted: false,
      project: { isActive: true },
      OR: [{ systemKind: null }, { systemKind: { not: TaskSystemKind.AD_HOC } }],
      AND: [
        {
          OR: [
            { project: { approvalStatus: ProjectApprovalStatus.PENDING_APPROVAL } },
            { lamp: { isApprovedForPlanning: false } },
          ],
        },
      ],
    },
  });

  const base =
    "No hay tareas con horas pendientes en proyectos activos. Revisa que las lámparas estén aprobadas para planning y tengan horas estimadas.";
  if (blockedByApproval > 0) {
    return `${base} Hay ${blockedByApproval} tarea(s) bloqueadas por proyecto o lámpara pendiente de aprobación.`;
  }
  return base;
}

export async function generatePlanning(
  args: GeneratePlanningArgs,
): Promise<GeneratedPlanning> {
  const replaceDraft = args.replaceDraft ?? true;
  const weekStart = getMondayOf(args.weekStart);
  const horizonDays = await planningHorizonDays(weekStart, [args.naveId]);
  const weekEnd = new Date(weekStart.getTime() + (horizonDays - 1) * DAY_MS);
  const { year, week } = isoWeek(weekStart);
  log.info({ naveId: args.naveId, year, week, horizonDays }, "generate planning start");

  const existing = await prisma.planning.findUnique({
    where: {
      naveId_year_week: { naveId: args.naveId, year, week },
    },
  });

  if (existing && existing.status === PlanningStatus.PUBLISHED && !replaceDraft) {
    throw new Error(
      "El planning de esta semana está publicado. Usa «Deshacer» para eliminarlo o regenera desde el panel.",
    );
  }

  const previousAssignments = existing
    ? await prisma.planningAssignment.findMany({
      where: { planningId: existing.id },
    })
    : [];

  const overrideAssignments = filterOverrideAssignments(previousAssignments);

  const planFromAt = args.planFromAt ?? new Date();

  const priorWeekAssignments = await getPriorPlanningAssignments({
    naveId: args.naveId,
    beforeWeekStart: weekStart,
    includeDraftPriorWeeks: true,
  });

  await assertNaveSchedulableTasksHaveOpenWorkOrder({
    naveId: args.naveId,
    weekStart,
    planFromAt,
    priorWeekAssignments,
  });

  const engineInput = await loadSolverInput({
    naveIds: [args.naveId],
    weekStart,
    weekEnd,
    planFrom: args.planFrom,
    planFromAt,
    previousAssignments,
    priorWeekAssignments,
  });

  if (engineInput.firstSchedulableDayIndex >= horizonDays) {
    throw new Error(
      "«Planificar desde» no deja ningún día laborable en la semana del calendario. Elige una fecha anterior o navega a otra semana.",
    );
  }

  const deferredHours = (engineInput.deferredTasks ?? []).reduce(
    (a, t) => a + t.hours,
    0,
  );

  const schedulableAdHocCount = await countSchedulableAdHocTasksForNaves(
    [args.naveId],
    weekStart,
  );

  if (engineInput.tasks.length === 0 && schedulableAdHocCount === 0) {
    const priorHours = priorWeekAssignments.reduce((a, x) => a + x.hours, 0);
    throw new Error(
      await buildNoSchedulableTasksMessage({
        deferredHours,
        priorHours,
        naveIds: [args.naveId],
      }),
    );
  }

  const solveStarted = Date.now();
  let result;
  try {
    result =
      engineInput.tasks.length === 0
        ? EMPTY_SOLVER_RESULT
        : await runPlanningEngine(engineInput);
  } catch (err) {
    if (err instanceof SolverInfeasibleError) {
      throw await planningErrorFromSolverInfeasible(err);
    }
    throw err;
  }
  log.info(
    {
      naveId: args.naveId,
      year,
      week,
      taskCount: engineInput.tasks.length,
      schedulableAdHocCount,
      solveMs: Date.now() - solveStarted,
      assignments: result.assignments.length,
    },
    "planning solver done",
  );

  const solverTaskLimitById = buildTaskWorkerLimitMap(engineInput.tasks);
  const workerConflicts = findTasksWithMultipleWorkers(result.assignments).filter(
    (c) => c.personIds.length > (solverTaskLimitById.get(c.taskId) ?? 1),
  );
  if (workerConflicts.length > 0) {
    log.error(
      { naveId: args.naveId, year, week, conflicts: workerConflicts },
      "planning rejected: task assigned to more workers than allowed",
    );
  }

  const { mergedAssignments, adHocTaskIds, overrideSlices, adHocUnplaced } =
    await mergeSolverWithOverridesAndAdHoc({
      naveId: args.naveId,
      weekStart,
      firstSchedulableDayIndex: engineInput.firstSchedulableDayIndex,
      overrideAssignments,
      solverAssignments: result.assignments,
      tasks: engineInput.tasks,
    });

  const workOrderIdByTaskId = buildWorkOrderIdByTaskId(
    engineInput.tasks.map((t) => ({ id: t.id, workOrderId: t.workOrderId })),
  );
  const limitByTaskId = buildTaskWorkerLimitMap(engineInput.tasks, overrideSlices);
  assertSingleWorkerPerWorkOrder(
    mergedAssignments,
    workOrderIdByTaskId,
    engineInput.workOrderNumberById,
    { limitByWorkOrderId: buildWorkOrderWorkerLimitMap(limitByTaskId, workOrderIdByTaskId) },
  );

  const totalUnplaced = result.unscheduledHours + deferredHours;
  if (
    mergedAssignments.length === 0 &&
    totalUnplaced > UNSCHEDULED_FAIL_THRESHOLD_HOURS
  ) {
    throw await buildUnscheduledPlanningFailure({
      totalUnplaced,
      deferredHours,
      warnings: result.warnings,
      firstSchedulableDayIndex: engineInput.firstSchedulableDayIndex,
    });
  }

  const planning = await prisma.$transaction(
    async (tx) => {
      if (existing) {
        await tx.planningAssignment.deleteMany({ where: { planningId: existing.id } });
      }

      const upserted = existing
        ? await tx.planning.update({
          where: { id: existing.id },
          data: {
            status: PlanningStatus.DRAFT,
            weekStart,
            weekEnd,
            publishedAt: null,
          },
        })
        : await tx.planning.create({
          data: {
            naveId: args.naveId,
            year,
            week,
            weekStart,
            weekEnd,
          },
        });

      if (mergedAssignments.length > 0) {
        await tx.planningAssignment.createMany({
          data: mergedAssignments.map((a) => ({
            planningId: upserted.id,
            taskId: a.taskId,
            personId: a.personId,
            date: a.date,
            startSlot: a.startSlot,
            endSlot: a.endSlot,
            hours: a.hours,
            process: a.process,
            isAfternoon: a.isAfternoon,
            isOverride:
              overrideSlices.some((override) => override.taskId === a.taskId) ||
              adHocTaskIds.has(a.taskId),
          })),
        });
      }

      return upserted;
    },
    { timeout: PLANNING_WRITE_TX_MS },
  );

  log.info(
    {
      planningId: planning.id,
      assignments: mergedAssignments.length,
      warnings: result.warnings.length,
    },
    "generate planning done",
  );

  const rawWarnings = [
    ...(engineInput.deferredTasks ?? []).map((t) => ({
      taskId: t.taskId,
      reason: `${t.hours.toFixed(1)}h aplazadas (no caben en esta semana por secado o cadena de procesos)`,
    })),
    ...adHocUnplacedWarnings(adHocUnplaced),
    ...result.warnings.map((w) => ({
      taskId: w.taskId,
      reason: w.reason,
    })),
  ];

  const warnings = [
    ...(await formatPlanningWarningMessages(rawWarnings)),
    ...(await applyStoredWorkOrderExecutors([planning.id])),
  ];

  return {
    planningId: planning.id,
    warnings,
    unscheduledHours: result.unscheduledHours + deferredHours + adHocUnplaced.reduce((a, u) => a + u.hours, 0),
    assignmentsCount: mergedAssignments.length,
  };
}

export async function generateGlobalPlanning(args: {
  weekStart: Date;
  replaceDraft?: boolean;
  planFrom?: PlanFrom;
  planFromAt?: Date;
  /** Horizonte multisemana: los borradores posteriores no cuentan y se borran al guardar esta semana. */
  clearFutureDrafts?: boolean;
  naves: Array<{ id: string; codigo: string }>;
}): Promise<GenerateGlobalPlanningResult> {
  const replaceDraft = args.replaceDraft ?? true;
  const weekStart = getMondayOf(args.weekStart);
  const { year, week } = isoWeek(weekStart);
  const naveIds = args.naves.map((nave) => nave.id);
  const horizonDays = await planningHorizonDays(weekStart, naveIds);
  const weekEnd = new Date(weekStart.getTime() + (horizonDays - 1) * DAY_MS);
  const planFromAt = args.planFromAt ?? new Date();

  log.info({ naveIds, year, week, horizonDays }, "generate global planning start");

  const existingPlannings = await prisma.planning.findMany({
    where: { naveId: { in: naveIds }, year, week },
  });
  const existingByNaveId = new Map(existingPlannings.map((row) => [row.naveId, row]));

  for (const existing of existingPlannings) {
    if (existing.status === PlanningStatus.PUBLISHED && !replaceDraft) {
      throw new Error(
        "El planning de esta semana está publicado. Usa «Deshacer» para eliminarlo o regenera desde el panel.",
      );
    }
  }

  const previousAssignments = existingPlannings.length
    ? await prisma.planningAssignment.findMany({
      where: { planningId: { in: existingPlannings.map((row) => row.id) } },
    })
    : [];

  const overrideAssignments = filterOverrideAssignments(previousAssignments);

  const priorWeekAssignments = await getPriorPlanningAssignmentsForNaves({
    naveIds,
    beforeWeekStart: weekStart,
    includeDraftPriorWeeks: true,
  });

  const engineInput = await loadSolverInput({
    naveIds,
    weekStart,
    weekEnd,
    planFrom: args.planFrom,
    planFromAt,
    previousAssignments,
    priorWeekAssignments,
  });

  if (engineInput.firstSchedulableDayIndex >= horizonDays) {
    throw new Error(
      "«Planificar desde» no deja ningún día laborable en la semana del calendario. Elige una fecha anterior o navega a otra semana.",
    );
  }

  const deferredHours = (engineInput.deferredTasks ?? []).reduce(
    (a, task) => a + task.hours,
    0,
  );

  const schedulableAdHocCount = await countSchedulableAdHocTasksForNaves(
    naveIds,
    weekStart,
    args.clearFutureDrafts,
  );

  if (engineInput.tasks.length === 0 && schedulableAdHocCount === 0) {
    const priorHours = priorWeekAssignments.reduce((a, x) => a + x.hours, 0);
    throw new Error(
      await buildNoSchedulableTasksMessage({
        deferredHours,
        priorHours,
        naveIds,
      }),
    );
  }

  const solveStarted = Date.now();
  let result;
  try {
    result =
      engineInput.tasks.length === 0
        ? EMPTY_SOLVER_RESULT
        : await runPlanningEngine(engineInput);
  } catch (err) {
    if (err instanceof SolverInfeasibleError) {
      throw await planningErrorFromSolverInfeasible(err);
    }
    throw err;
  }

  log.info(
    {
      naveIds,
      year,
      week,
      taskCount: engineInput.tasks.length,
      schedulableAdHocCount,
      solveMs: Date.now() - solveStarted,
      assignments: result.assignments.length,
    },
    "global planning solver done",
  );

  const globalSolverTaskLimitById = buildTaskWorkerLimitMap(engineInput.tasks);
  const workerConflicts = findTasksWithMultipleWorkers(result.assignments).filter(
    (c) => c.personIds.length > (globalSolverTaskLimitById.get(c.taskId) ?? 1),
  );
  if (workerConflicts.length > 0) {
    log.error(
      { naveIds, year, week, conflicts: workerConflicts },
      "global planning rejected: task assigned to more workers than allowed",
    );
  }

  const { mergedAssignments, adHocTaskIds, overrideSlices, adHocUnplaced } =
    await mergeSolverWithOverridesAndAdHoc({
      naveIds,
      weekStart,
      firstSchedulableDayIndex: engineInput.firstSchedulableDayIndex,
      overrideAssignments,
      solverAssignments: result.assignments,
      tasks: engineInput.tasks,
      ignoreFutureDrafts: args.clearFutureDrafts,
    });

  const workOrderIdByTaskId = buildWorkOrderIdByTaskId(
    engineInput.tasks.map((task) => ({ id: task.id, workOrderId: task.workOrderId })),
  );
  const limitByTaskId = buildTaskWorkerLimitMap(engineInput.tasks, overrideSlices);
  assertSingleWorkerPerWorkOrder(
    mergedAssignments,
    workOrderIdByTaskId,
    engineInput.workOrderNumberById,
    { limitByWorkOrderId: buildWorkOrderWorkerLimitMap(limitByTaskId, workOrderIdByTaskId) },
  );

  const totalUnplaced = result.unscheduledHours + deferredHours;
  if (
    mergedAssignments.length === 0 &&
    totalUnplaced > UNSCHEDULED_FAIL_THRESHOLD_HOURS
  ) {
    throw await buildUnscheduledPlanningFailure({
      totalUnplaced,
      deferredHours,
      warnings: result.warnings,
      firstSchedulableDayIndex: engineInput.firstSchedulableDayIndex,
    });
  }

  const assignmentsByNaveId = new Map<string, EngineAssignment[]>();
  for (const naveId of naveIds) {
    assignmentsByNaveId.set(naveId, []);
  }
  const adHocNaveIdByTaskId = await loadAdHocNaveIdByTaskId([...adHocTaskIds]);
  for (const assignment of mergedAssignments) {
    const naveId =
      engineInput.naveIdByTaskId.get(assignment.taskId) ??
      adHocNaveIdByTaskId.get(assignment.taskId);
    if (!naveId) {
      log.warn(
        { taskId: assignment.taskId },
        "global planning assignment skipped: nave not resolved",
      );
      continue;
    }
    assignmentsByNaveId.get(naveId)?.push(assignment);
  }

  const overrideTaskIds = new Set([
    ...overrideAssignments.map((assignment) => assignment.taskId),
    ...adHocTaskIds,
  ]);

  const perNave: NavePlanningResult[] = [];
  await prisma.$transaction(
    async (tx) => {
      if (args.clearFutureDrafts) {
        await clearFutureDraftPlanningsAll(naveIds, weekStart, tx);
      }
      await tx.planningAssignment.deleteMany({
        where: { planningId: { in: existingPlannings.map((row) => row.id) } },
      });

      for (const nave of args.naves) {
        const existing = existingByNaveId.get(nave.id);
        const naveAssignments = assignmentsByNaveId.get(nave.id) ?? [];
        const upserted = existing
          ? await tx.planning.update({
            where: { id: existing.id },
            data: {
              status: PlanningStatus.DRAFT,
              weekStart,
              weekEnd,
              publishedAt: null,
            },
          })
          : await tx.planning.create({
            data: {
              naveId: nave.id,
              year,
              week,
              weekStart,
              weekEnd,
            },
          });

        if (naveAssignments.length > 0) {
          await tx.planningAssignment.createMany({
            data: naveAssignments.map((assignment) => ({
              planningId: upserted.id,
              taskId: assignment.taskId,
              personId: assignment.personId,
              date: assignment.date,
              startSlot: assignment.startSlot,
              endSlot: assignment.endSlot,
              hours: assignment.hours,
              process: assignment.process,
              isAfternoon: assignment.isAfternoon,
              isOverride: overrideTaskIds.has(assignment.taskId),
            })),
          });
        }

        perNave.push({
          planningId: upserted.id,
          naveId: nave.id,
          naveCodigo: nave.codigo,
          warnings: [],
          unscheduledHours: 0,
          assignmentsCount: naveAssignments.length,
        });
      }
    },
    { timeout: PLANNING_WRITE_TX_MS * Math.max(args.naves.length, 1) },
  );

  const rawWarnings = [
    ...(engineInput.deferredTasks ?? []).map((task) => ({
      taskId: task.taskId,
      reason: `${task.hours.toFixed(1)}h aplazadas (no caben en esta semana por secado o cadena de procesos)`,
    })),
    ...adHocUnplacedWarnings(adHocUnplaced),
    ...result.warnings.map((warning) => ({
      taskId: warning.taskId,
      reason: warning.reason,
    })),
  ];
  const warnings = [
    ...(await formatPlanningWarningMessages(rawWarnings)),
    ...(await applyStoredWorkOrderExecutors(perNave.map((row) => row.planningId))),
  ];

  log.info(
    {
      planningIds: perNave.map((row) => row.planningId),
      assignments: mergedAssignments.length,
      warnings: warnings.length,
    },
    "generate global planning done",
  );

  return {
    perNave,
    warnings,
    unscheduledHours: result.unscheduledHours + deferredHours + adHocUnplaced.reduce((a, u) => a + u.hours, 0),
    assignmentsCount: mergedAssignments.length,
    planningIds: perNave.map((row) => row.planningId),
  };
}

export async function publishPlanning(planningId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await assertPlanningAssignmentsWorkOrderWorkers(tx, planningId);

    const planning = await tx.planning.update({
      where: { id: planningId },
      data: { status: PlanningStatus.PUBLISHED, publishedAt: new Date() },
    });
    const alerts = await detectPlanningPublishNotifications(tx, planning.id);
    for (const alert of alerts) {
      await emitNotificationTx(tx, {
        type: alert.type,
        title: alert.title,
        body: alert.body,
        payload: alert.payload as never,
        planningId: planning.id,
        naveId: planning.naveId,
        recipientUserIds: alert.recipientUserIds,
        scopeKey: (alert.payload as { eventKey?: string }).eventKey,
      });
    }
  });
}

export async function publishAllPlanningsForWeek(
  weekStart: Date,
): Promise<{ publishedCount: number }> {
  const monday = getMondayOf(weekStart);
  const { year, week } = isoWeek(monday);
  const drafts = await prisma.planning.findMany({
    where: { year, week, status: PlanningStatus.DRAFT },
    select: { id: true },
    orderBy: { naveId: "asc" },
  });

  for (const draft of drafts) {
    await publishPlanning(draft.id);
  }

  log.info({ year, week, publishedCount: drafts.length }, "all plannings published for week");
  return { publishedCount: drafts.length };
}

export async function hasFuturePlannings(
  naveId: string,
  weekStart: Date,
): Promise<boolean> {
  const monday = getMondayOf(weekStart);
  const count = await prisma.planning.count({
    where: { naveId, weekStart: { gt: monday } },
  });
  return count > 0;
}

export async function listFuturePlannings(
  naveId: string,
  weekStart: Date,
): Promise<Array<{ weekStart: Date; status: PlanningStatus }>> {
  const monday = getMondayOf(weekStart);
  return prisma.planning.findMany({
    where: { naveId, weekStart: { gt: monday } },
    orderBy: { weekStart: "asc" },
    select: { weekStart: true, status: true },
  });
}

export async function undoPlanning(args: {
  naveId: string;
  weekStart: Date;
  includeFutureWeeks?: boolean;
}): Promise<{ deletedCount: number }> {
  const weekStart = getMondayOf(args.weekStart);
  const includeFutureWeeks = args.includeFutureWeeks ?? false;
  const { year, week } = isoWeek(weekStart);

  const existing = await prisma.planning.findUnique({
    where: {
      naveId_year_week: { naveId: args.naveId, year, week },
    },
  });
  if (!existing) {
    throw new Error("No hay planning para esta semana.");
  }

  if (!includeFutureWeeks && (await hasFuturePlannings(args.naveId, weekStart))) {
    throw new Error(
      "No se puede deshacer: hay plannings de semanas posteriores. Elimínalos primero o deshaz también las semanas posteriores.",
    );
  }

  if (await hasRegistrosFromWeek(args.naveId, weekStart)) {
    throw new Error(
      "No se puede deshacer: hay registros de horas en esta semana o posteriores. Usa Regenerar.",
    );
  }

  const deletedCount = await prisma.$transaction(
    async (tx) => {
      if (includeFutureWeeks) {
        const result = await tx.planning.deleteMany({
          where: {
            naveId: args.naveId,
            weekStart: { gte: weekStart },
          },
        });
        return result.count;
      }

      await tx.planning.delete({ where: { id: existing.id } });
      return 1;
    },
    { timeout: PLANNING_WRITE_TX_MS },
  );

  log.info(
    {
      naveId: args.naveId,
      year,
      week,
      planningId: existing.id,
      includeFutureWeeks,
      deletedCount,
    },
    "planning undone",
  );

  return { deletedCount };
}

export async function undoPlanningAllNaves(args: {
  weekStart: Date;
  includeFutureWeeks?: boolean;
}): Promise<{ deletedCount: number }> {
  const naveIds = await loadActiveNaveIdsOrdered();
  let deletedCount = 0;

  for (const naveId of naveIds) {
    try {
      const result = await undoPlanning({
        naveId,
        weekStart: args.weekStart,
        includeFutureWeeks: args.includeFutureWeeks,
      });
      deletedCount += result.deletedCount;
    } catch (err) {
      if (err instanceof Error && err.message === "No hay planning para esta semana.") {
        continue;
      }
      throw err;
    }
  }

  if (deletedCount === 0) {
    throw new Error("No hay planning para esta semana.");
  }

  return { deletedCount };
}

export {
  clearFutureDraftPlannings,
  hasPublishedFuturePlannings,
  clearFutureDraftPlanningsAll,
  hasPublishedFuturePlanningsAll,
} from "@/features/planning/planning-horizon";

export { getMondayOf, isoWeek };
