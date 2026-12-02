import { prisma } from "@/lib/db";
import { childLogger } from "@/lib/logger";
import { runPlanningEngine, SolverInfeasibleError } from "./engine";
import type { PlanFrom } from "@/features/planning/plan-from";
import { loadSolverInput } from "./load-engine-input";
import { assertWeekUnchanged, loadReplanScope, type ReplanScope } from "./replan-scope";
import {
  PlanningStatus,
  ProjectApprovalStatus,
  TaskSystemKind,
  type Prisma,
} from "@/generated/prisma";
import { formatPlanningWarningMessages } from "@/features/planning/format-warnings";
import {
  UnstaffedWeekError,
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
} from "@/features/planning/validate-assignments";
import { buildWorkOrderIdByTaskId } from "@/features/work-orders/planning";
import { applyStoredWorkOrderExecutors } from "@/features/work-orders/apply-work-order-executors";
import { MANUAL_OWNER_UNAVAILABLE } from "@/features/work-orders/choose-owners";
import { planningHorizonDays } from "./saturday";
import { planSupportSlots, solveWithPairs } from "./pair-work-orders";
import type { EngineAssignment } from "./engine/types";
import {
  buildAdHocPlanningAssignmentsForNaves,
  countSchedulableAdHocTasksForNaves,
  loadAdHocNaveIdByTaskId,
  adHocUnplacedWarnings,
} from "@/features/ad-hoc/schedule-ad-hoc-tasks";

export { hasRegistrosFromWeek } from "@/features/planning/planning-registros";

const log = childLogger({ module: "planning.service" });

const DAY_MS = 24 * 60 * 60 * 1000;

/** DB writes only; CP-SAT solver runs outside the transaction (often 10–60s). */
const PLANNING_WRITE_TX_MS = 30_000;

/** Por debajo de 15 min de hueco sin colocar no bloqueamos el guardado del borrador. */
const UNSCHEDULED_FAIL_THRESHOLD_HOURS = 0.25;

export interface GeneratePlanningArgs {
  naveId: string;
  weekStart: Date;
  replaceDraft?: boolean;
  planFrom?: PlanFrom;
  planFromAt?: Date;
  now?: Date;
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
  /** Parte de `warnings` sobre horas que no caben esta semana y pasan a la siguiente. */
  carryOverWarnings: string[];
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
  coveredHours: number;
  naveIds: string[];
}): Promise<string> {
  if (args.deferredHours > 0) {
    return `Hay ${args.deferredHours.toFixed(1)}h pendientes que no pueden empezar en esta semana (tiempos de secado o cadena de procesos). Planifica una semana posterior o revisa el orden de las tareas.`;
  }
  if (args.coveredHours > UNSCHEDULED_FAIL_THRESHOLD_HOURS) {
    return "No quedan horas por planificar en esta semana: el trabajo ya está cubierto en otras semanas. Revisa esas semanas en el calendario o deshaz/regenera desde la semana donde empezó el planning.";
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
  const weekStart = getMondayOf(args.weekStart);
  const naveIds = [args.naveId];
  const scope = await loadReplanScope({
    naveIds,
    weekStart,
    horizonDays: await planningHorizonDays(weekStart, naveIds),
    planFrom: args.planFrom,
    planFromAt: args.planFromAt,
    now: args.now,
  });
  await assertNaveSchedulableTasksHaveOpenWorkOrder({
    naveId: args.naveId,
    coveredHoursByTask: scope.coveredHoursByTask,
    now: scope.now,
  });
  const result = await generateGlobalPlanning({
    weekStart,
    replaceDraft: args.replaceDraft,
    planFrom: args.planFrom,
    planFromAt: args.planFromAt,
    scope,
    naves: [{ id: args.naveId, codigo: "" }],
  });
  return {
    planningId: result.planningIds[0]!,
    warnings: result.warnings,
    unscheduledHours: result.unscheduledHours,
    assignmentsCount: result.assignmentsCount,
  };
}

export async function generateGlobalPlanning(args: {
  weekStart: Date;
  replaceDraft?: boolean;
  planFrom?: PlanFrom;
  planFromAt?: Date;
  /** Horizonte multisemana: los borradores posteriores no cuentan y se borran al guardar esta semana. */
  clearFutureDrafts?: boolean;
  /** Semanas publicadas posteriores que se confirmó rehacer: se borran con los borradores. */
  replacePublishedWeeks?: Date[];
  /** Rehacer la semana aunque no quede nada que colocar (vacía lo que se sustituye). */
  allowNothingToPlace?: boolean;
  scope: ReplanScope;
  naves: Array<{ id: string; codigo: string }>;
}): Promise<GenerateGlobalPlanningResult> {
  const replaceDraft = args.replaceDraft ?? true;
  const weekStart = getMondayOf(args.weekStart);
  const { year, week } = isoWeek(weekStart);
  const naveIds = args.naves.map((nave) => nave.id);
  const horizonDays = await planningHorizonDays(weekStart, naveIds);
  const weekEnd = new Date(weekStart.getTime() + (horizonDays - 1) * DAY_MS);
  const { scope } = args;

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

  const engineInput = await loadSolverInput({
    naveIds,
    weekStart,
    weekEnd,
    planFrom: args.planFrom,
    planFromAt: args.planFromAt,
    scope,
  });

  if (engineInput.firstSchedulableDayIndex >= horizonDays) {
    throw new Error(
      "«Planificar desde» no deja ningún día laborable en la semana del calendario. Elige una fecha anterior o navega a otra semana.",
    );
  }

  const deferredHours = [
    ...(engineInput.deferredTasks ?? []),
    ...engineInput.blockedTasks,
  ].reduce((a, task) => a + task.hours, 0);

  const schedulableAdHocCount = await countSchedulableAdHocTasksForNaves(
    naveIds,
    weekStart,
    args.clearFutureDrafts,
    scope.now,
  );

  // Sin nada que colocar: es un error salvo que la semana ya tenga trabajo por delante que se
  // conserva o que lo pendiente espere a un responsable (eso es un aviso).
  const keepsUpcomingWork = scope.kept.some((r) => r.date.getTime() >= scope.today.getTime());
  const waitsForChosen = engineInput.blockedTasks.some((t) => t.cause === "manual");
  const nothingToPlace =
    engineInput.tasks.length === 0 &&
    schedulableAdHocCount === 0 &&
    !keepsUpcomingWork &&
    !waitsForChosen &&
    !args.allowNothingToPlace;
  if (nothingToPlace && engineInput.blockedTasks.length > 0) {
    throw new UnstaffedWeekError(
      {
        summary:
          "No se ha podido generar planning: ninguna tarea pendiente tiene operario disponible esta semana.",
        warnings: await formatPlanningWarningMessages(engineInput.blockedTasks),
        unscheduledHours: deferredHours,
      },
      scope.replaced.map((row) => row.id),
    );
  }
  if (nothingToPlace) {
    throw new Error(
      await buildNoSchedulableTasksMessage({
        deferredHours,
        coveredHours: [...scope.coveredHoursByTask.values()].reduce((a, h) => a + h, 0),
        naveIds,
      }),
    );
  }

  const solveStarted = Date.now();
  let result;
  let solvedTasks = engineInput.tasks;
  try {
    ({ result, tasks: solvedTasks } =
      engineInput.tasks.length === 0
        ? { result: EMPTY_SOLVER_RESULT, tasks: engineInput.tasks }
        : await solveWithPairs(engineInput, engineInput.workOrderPairs, runPlanningEngine));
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

  // Solo se valida lo nuevo: lo que se conserva es historia o decisión manual y no se toca.
  const limitByTaskId = buildTaskWorkerLimitMap(solvedTasks);
  const workOrderIdByTaskId = buildWorkOrderIdByTaskId(engineInput.tasks);
  assertSingleWorkerPerTask(result.assignments, { limitByTaskId });
  assertSingleWorkerPerWorkOrder(
    result.assignments,
    workOrderIdByTaskId,
    engineInput.workOrderNumberById,
    { limitByWorkOrderId: buildWorkOrderWorkerLimitMap(limitByTaskId, workOrderIdByTaskId) },
  );

  const { slices: adHocSlices, unplaced: adHocUnplaced } =
    await buildAdHocPlanningAssignmentsForNaves({
      naveIds,
      weekStart,
      firstSchedulableDayIndex: engineInput.firstSchedulableDayIndex,
      occupied: [
        ...result.assignments,
        ...scope.kept,
        // Lo que ocupará el apoyo de las OT de dos (applyStoredWorkOrderExecutors).
        ...planSupportSlots(result.assignments, solvedTasks, engineInput.workOrderPairs).flatMap((p) =>
          p.collides ? [] : p.slots,
        ),
      ],
      alreadyPlannedTaskIds: new Set(),
      ignoreFutureDrafts: args.clearFutureDrafts,
      now: scope.now,
    });
  const adHocTaskIds = new Set(adHocSlices.map((slice) => slice.taskId));
  const newAssignments: EngineAssignment[] = [...result.assignments, ...adHocSlices];
  const assignmentsCount = scope.kept.length + newAssignments.length;

  const totalUnplaced = result.unscheduledHours + deferredHours;
  if (
    assignmentsCount === 0 &&
    !waitsForChosen &&
    !args.allowNothingToPlace &&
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
  for (const assignment of newAssignments) {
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

  // Imprevistas y OT resueltas ya con sus dos operarios (la elección, como al aplicarla después).
  const overrideTaskIds = new Set([
    ...adHocTaskIds,
    ...solvedTasks.filter((t, i) => t !== engineInput.tasks[i]).map((t) => t.id),
  ]);

  const perNave: NavePlanningResult[] = [];
  await prisma.$transaction(
    async (tx) => {
      await assertWeekUnchanged(tx, {
        naveIds,
        weekStart,
        clearFutureDrafts: args.clearFutureDrafts,
        scope,
      });
      if (args.clearFutureDrafts) {
        await clearFutureDraftPlanningsAll(naveIds, weekStart, tx, args.replacePublishedWeeks);
      }
      await tx.planningAssignment.deleteMany({
        where: { id: { in: scope.replaced.map((row) => row.id) } },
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

  // Lo que no cabe esta semana: en varias semanas pasa a la siguiente.
  const ownerUnavailable = engineInput.ownerWarnings.filter((w) => w.endsWith(MANUAL_OWNER_UNAVAILABLE));
  const carryOverWarnings = [
    ...ownerUnavailable,
    ...(await formatPlanningWarningMessages([
    ...(engineInput.deferredTasks ?? []).map((task) => ({
      taskId: task.taskId,
      reason: `${task.hours.toFixed(1)}h aplazadas (no caben en esta semana por secado o cadena de procesos)`,
    })),
    ...engineInput.blockedTasks,
    ...adHocUnplacedWarnings(adHocUnplaced),
    ...result.warnings.map((warning) => ({
      taskId: warning.taskId,
      reason: warning.reason,
    })),
  ])),
  ];
  const warnings = [
    ...carryOverWarnings,
    ...(await formatPlanningWarningMessages(
      engineInput.overtakenTaskIds.map((taskId) => ({
        taskId,
        reason: "quedan procesos posteriores ya planificados antes de esta semana; regenera antes la semana en curso",
      })),
    )),
    ...engineInput.ownerWarnings.filter((w) => !ownerUnavailable.includes(w)),
    ...(await applyStoredWorkOrderExecutors(
      perNave.map((row) => row.planningId),
      new Date(Math.max(scope.cut.getTime(), scope.today.getTime())),
    )),
  ];

  log.info(
    {
      planningIds: perNave.map((row) => row.planningId),
      assignments: assignmentsCount,
      warnings: warnings.length,
    },
    "generate global planning done",
  );

  return {
    perNave,
    warnings,
    carryOverWarnings,
    unscheduledHours: result.unscheduledHours + deferredHours + adHocUnplaced.reduce((a, u) => a + u.hours, 0),
    assignmentsCount,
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
