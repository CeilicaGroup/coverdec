import { prisma } from "@/lib/db";
import { PlanningJobStatus } from "@/generated/prisma";
import { childLogger } from "@/lib/logger";
import { revalidatePath } from "next/cache";
import type { PlanningHorizonMode } from "./planning-horizon-schema";
import { planningHorizonModeSchema } from "./planning-horizon-schema";
import { generatePlanningAllNaves } from "./planning-all-naves";
import {
  addWeeks,
  listPublishedFutureWeeks,
  countPendingPlanningHoursAll,
  isHorizonEmptyWeekError,
  isMultiWeekMode,
  maxWeeksForMode,
  PENDING_DONE_THRESHOLD_HOURS,
  relevantPendingHours,
  shouldContinueHorizon,
} from "./planning-horizon";
import { loadActiveNaveIdsOrdered } from "@/features/naves/active-naves";
import { assertPlanFromDateInWorkWeek } from "./plan-from";
import { planningHorizonDays } from "./saturday";
import { getMondayOf } from "@/lib/week";
import { todayPlanningDate } from "@/features/work-orders/plan-executor-changes";
import {
  UnstaffedWeekError,
  isPlanningGenerationError,
  planningErrorFromMessage,
} from "./planning-generation-error";

const log = childLogger({ module: "planning.job" });

const STALE_JOB_TIMEOUT_MS = 15 * 60 * 1000;

export interface PlanningJobProgress {
  weeksGenerated: number;
  maxWeeks: number;
  currentWeekLabel: string;
  totalAssignments: number;
  totalUnscheduledHours: number;
  warningCount: number;
}

export interface PlanningJobResult {
  weeksGenerated: number;
  totalAssignments: number;
  totalUnscheduledHours: number;
  warnings: string[];
}

export async function getActivePlanningJob() {
  if (!hasPlanningJobDelegate()) return null;
  await cleanupStaleJobs();
  return prisma.planningJob.findFirst({
    where: {
      status: { in: [PlanningJobStatus.PENDING, PlanningJobStatus.RUNNING] },
    },
    orderBy: { createdAt: "desc" },
  });
}

export async function getPlanningJobById(jobId: string) {
  if (!hasPlanningJobDelegate()) return null;
  return prisma.planningJob.findUnique({ where: { id: jobId } });
}

function hasPlanningJobDelegate(): boolean {
  return "planningJob" in prisma && prisma.planningJob != null;
}

export async function startPlanningJob(input: {
  weekStart: string;
  horizonMode: PlanningHorizonMode;
  planFromDate?: string;
  /** Semanas posteriores publicadas que se confirmó volver a borrador. */
  confirmedPublishedWeeks?: string[];
}): Promise<string> {
  if (!hasPlanningJobDelegate()) {
    throw new Error(
      "El modelo PlanningJob no está disponible. Ejecuta prisma generate y reinicia la aplicación.",
    );
  }

  const existing = await getActivePlanningJob();
  if (existing) {
    throw new Error(
      "Ya hay un planning en proceso de generación. Espera a que termine.",
    );
  }

  if (input.planFromDate) {
    assertPlanFromDateInWorkWeek(
      input.weekStart,
      input.planFromDate,
      await planningHorizonDays(new Date(input.weekStart)),
    );
  }

  const job = await prisma.planningJob.create({
    data: {
      status: PlanningJobStatus.PENDING,
      horizonMode: input.horizonMode as never,
      weekStart: new Date(input.weekStart),
      planFromDate: input.planFromDate,
      confirmedPublishedWeeks: input.confirmedPublishedWeeks ?? [],
    },
  });

  log.info({ jobId: job.id, weekStart: input.weekStart }, "planning job created");
  return job.id;
}

function weekIsoFromDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Primera semana desde `weekStart` a la que aún le queda algún día laborable desde hoy. */
export async function firstWeekWithDaysLeft(
  weekStart: Date,
  naveIds: string[],
  today: Date,
): Promise<Date> {
  let monday = getMondayOf(weekStart);
  for (;;) {
    const lastDay = new Date(
      monday.getTime() + ((await planningHorizonDays(monday, naveIds)) - 1) * 24 * 3_600_000,
    );
    if (lastDay.getTime() >= today.getTime()) return monday;
    monday = addWeeks(monday, 1);
  }
}

export async function executePlanningJob(jobId: string): Promise<void> {
  const job = await prisma.planningJob.findUnique({ where: { id: jobId } });
  if (!job) {
    log.error({ jobId }, "planning job not found");
    return;
  }
  if (job.status !== PlanningJobStatus.PENDING) {
    log.warn({ jobId, status: job.status }, "planning job not in PENDING state, skipping");
    return;
  }

  await prisma.planningJob.update({
    where: { id: jobId },
    data: { status: PlanningJobStatus.RUNNING, startedAt: new Date() },
  });

  try {
    const horizonMode = planningHorizonModeSchema.parse(job.horizonMode);
    const maxWeeks = maxWeeksForMode(horizonMode);
    const naveIds = await loadActiveNaveIdsOrdered();
    // Un único «ahora» para todas las semanas del job.
    const now = new Date();
    const today = todayPlanningDate(now);
    const firstWeek = isMultiWeekMode(horizonMode)
      ? await firstWeekWithDaysLeft(job.weekStart, naveIds, today)
      : getMondayOf(job.weekStart);
    if (firstWeek.getTime() < getMondayOf(today).getTime()) {
      throw new Error("Esta semana ya ha pasado. Regenera la semana actual.");
    }
    const weekStart = weekIsoFromDate(firstWeek);
    // La confirmación solo cubre las semanas que se listaron: si se ha publicado otra, se vuelve a pedir.
    const confirmed = new Set(job.confirmedPublishedWeeks);
    const assertPublishedConfirmed = async (from: Date) => {
      if (!isMultiWeekMode(horizonMode)) return;
      const published = await listPublishedFutureWeeks(naveIds, from);
      if (published.some((w) => !confirmed.has(w))) {
        throw new Error(
          "Se ha publicado otra semana posterior mientras tanto. Vuelve a generar para confirmarla.",
        );
      }
    };
    await assertPublishedConfirmed(firstWeek);
    // Nada se coloca en el pasado, aunque la fecha elegida sea anterior a hoy.
    const planFromDate = new Date(
      Math.max(
        firstWeek.getTime(),
        today.getTime(),
        job.planFromDate ? Date.parse(`${job.planFromDate}T00:00:00.000Z`) : 0,
      ),
    );

    let weekIndex = 0;
    let weeksGenerated = 0;
    let totalAssignments = 0;
    // Lo que no cabe en una semana pasa a la siguiente: de eso solo cuenta lo de la última.
    let totalUnscheduled = 0;
    let lastCarryOver: string[] = [];
    const otherWarnings = new Set<string>();
    const allWarnings = () => [...lastCarryOver, ...otherWarnings];
    // Varias semanas: la primera que no puede colocar nada por ausencias se salta y se rehace al
    // final, vacía; si no se coloca nada en ninguna, el error de la primera y todo intacto.
    let unstaffedError: UnstaffedWeekError | null = null;
    let skippedFirstWeek = false;
    let staleRowIds: string[] = [];
    let totalPendingBefore = 0;
    let projectPendingBefore = 0;

    const projectId =
      horizonMode.kind === "PROJECT" ? horizonMode.projectId : undefined;

    const initialSnapshot = await countPendingPlanningHoursAll({
      naveIds,
      beforeWeekStart: addWeeks(new Date(weekStart), 0),
      projectId,
      now,
    });
    totalPendingBefore = initialSnapshot.totalPendingHours;
    projectPendingBefore = projectId
      ? (initialSnapshot.projectPendingHours.get(projectId) ?? 0)
      : 0;

    while (weekIndex < maxWeeks) {
      const currentWeekStart = addWeeks(new Date(weekStart), weekIndex);
      const weekIso = weekIsoFromDate(currentWeekStart);
      const weekNum = weekIndex + 1;

      const currentWeekLabel =
        maxWeeks > 1
          ? `Generando S${weekNum}${maxWeeks <= 4 ? `/${maxWeeks}` : ""}…`
          : "Generando planning…";

      await prisma.planningJob.update({
        where: { id: jobId },
        data: {
          progress: {
            weeksGenerated,
            maxWeeks,
            currentWeekLabel,
            totalAssignments,
            totalUnscheduledHours: totalUnscheduled,
            warningCount: allWarnings().length,
          } satisfies PlanningJobProgress,
        },
      });

      if (weekIndex > 0) await assertPublishedConfirmed(addWeeks(currentWeekStart, -1));
      let result;
      try {
        result = await generatePlanningAllNaves({
          weekStart: new Date(weekIso),
          replaceDraft: true,
          clearFutureDrafts: weeksGenerated === 0 && isMultiWeekMode(horizonMode),
          replacePublishedWeeks:
            weeksGenerated === 0 ? [...confirmed].map((w) => new Date(`${w}T00:00:00.000Z`)) : [],
          excludeRowIds: staleRowIds,
          planFrom: weekIndex === 0 ? "DATE" : "WEEK_START",
          planFromAt: weekIndex === 0 ? planFromDate : currentWeekStart,
          now,
        });
      } catch (err) {
        if (isMultiWeekMode(horizonMode) && err instanceof UnstaffedWeekError) {
          log.info({ jobId, weekIso, weekIndex }, "skipping week with nobody available");
          unstaffedError ??= err;
          if (weekIndex === 0) {
            skippedFirstWeek = true;
            staleRowIds = err.replacedRowIds;
          }
          weekIndex += 1;
          continue;
        }
        if (weekIndex > 0 && isHorizonEmptyWeekError(err)) {
          const snapshot = await countPendingPlanningHoursAll({
            naveIds,
            beforeWeekStart: addWeeks(getMondayOf(new Date(weekStart)), weekIndex),
            projectId,
            now,
          });
          const projectPending = projectId
            ? (snapshot.projectPendingHours.get(projectId) ?? 0)
            : 0;
          const pendingAfter = relevantPendingHours(
            horizonMode,
            snapshot.totalPendingHours,
            projectPending,
          );

          log.info(
            {
              jobId,
              weekIso,
              weekIndex,
              pendingAfter,
            },
            "skipping week with no schedulable work",
          );

          weekIndex += 1;
          if (pendingAfter <= PENDING_DONE_THRESHOLD_HOURS) {
            break;
          }
          continue;
        }
        throw err;
      }

      weeksGenerated += 1;
      weekIndex += 1;
      totalAssignments += result.assignmentsCount;
      totalUnscheduled = result.unscheduledHours;
      lastCarryOver = result.carryOverWarnings;
      for (const w of result.warnings) if (!lastCarryOver.includes(w)) otherWarnings.add(w);

      const snapshot = await countPendingPlanningHoursAll({
        naveIds,
        beforeWeekStart: addWeeks(getMondayOf(new Date(weekStart)), weeksGenerated),
        projectId,
        now,
      });

      const projectPending = projectId
        ? (snapshot.projectPendingHours.get(projectId) ?? 0)
        : 0;

      const progress = shouldContinueHorizon({
        mode: horizonMode,
        anchorWeekStart: getMondayOf(new Date(weekStart)),
        weeksGenerated,
        totalPendingBeforeHours: totalPendingBefore,
        totalPendingAfterHours: snapshot.totalPendingHours,
        projectPendingBeforeHours: projectPendingBefore,
        projectPendingAfterHours: projectPending,
        lastWeekOutstandingHours: result.unscheduledHours,
      });

      totalPendingBefore = snapshot.totalPendingHours;
      projectPendingBefore = projectPending;

      if (!progress.shouldContinue) break;
    }

    if (weeksGenerated === 0 && unstaffedError) throw unstaffedError;
    if (skippedFirstWeek && weeksGenerated > 0) {
      // Quita de la primera semana lo que ya no vale (la ausente); lo pendiente está en las siguientes.
      const first = await generatePlanningAllNaves({
        weekStart: new Date(weekStart),
        replaceDraft: true,
        planFrom: "DATE",
        planFromAt: planFromDate,
        now,
        allowNothingToPlace: true,
      });
      totalAssignments += first.assignmentsCount;
    }

    const jobResult: PlanningJobResult = {
      weeksGenerated,
      totalAssignments,
      totalUnscheduledHours: totalUnscheduled,
      warnings: allWarnings(),
    };

    await prisma.planningJob.update({
      where: { id: jobId },
      data: {
        status: PlanningJobStatus.COMPLETED,
        completedAt: new Date(),
        result: jobResult as never,
        progress: {
          weeksGenerated,
          maxWeeks,
          currentWeekLabel: "Completado",
          totalAssignments,
          totalUnscheduledHours: totalUnscheduled,
          warningCount: allWarnings().length,
        } satisfies PlanningJobProgress,
      },
    });

    revalidatePath("/dashboard", "layout");
    log.info(
      { jobId, weeksGenerated, totalAssignments },
      "planning job completed",
    );
  } catch (err) {
    const structured = isPlanningGenerationError(err)
      ? err
      : planningErrorFromMessage(
          err instanceof Error ? err.message : "Error desconocido",
        );

    await prisma.planningJob.update({
      where: { id: jobId },
      data: {
        status: PlanningJobStatus.FAILED,
        completedAt: new Date(),
        error: structured.summary,
        result: {
          weeksGenerated: 0,
          totalAssignments: 0,
          totalUnscheduledHours: structured.unscheduledHours,
          warnings: structured.warnings,
        } satisfies PlanningJobResult,
      },
    });

    revalidatePath("/dashboard", "layout");
    log.error({ jobId, err }, "planning job failed");
  }
}

export async function cleanupStaleJobs(): Promise<number> {
  if (!hasPlanningJobDelegate()) {
    log.warn("planningJob delegate missing — run prisma generate and restart");
    return 0;
  }

  const cutoff = new Date(Date.now() - STALE_JOB_TIMEOUT_MS);
  const result = await prisma.planningJob.updateMany({
    where: {
      status: { in: [PlanningJobStatus.PENDING, PlanningJobStatus.RUNNING] },
      createdAt: { lt: cutoff },
    },
    data: {
      status: PlanningJobStatus.FAILED,
      completedAt: new Date(),
      error: "Job expirado por timeout",
    },
  });

  if (result.count > 0) {
    log.warn({ count: result.count }, "stale planning jobs cleaned up");
  }
  return result.count;
}
