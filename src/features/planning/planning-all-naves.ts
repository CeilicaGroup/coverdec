import { loadActiveNavesOrdered } from "@/features/naves/active-naves";
import { assertActiveNavesSchedulableTasksHaveOpenWorkOrder } from "@/features/work-orders/require-for-planning";
import { assertSchedulableTransportTasksHaveOperators } from "@/features/projects/transport-operators";
import { getMondayOf } from "@/lib/week";
import type { PlanFrom } from "@/features/planning/plan-from";
import { loadReplanScope } from "./replan-scope";
import { planningHorizonDays } from "./saturday";
import {
  generateGlobalPlanning,
  type GenerateGlobalPlanningResult,
  type NavePlanningResult,
} from "./service";

export type { NavePlanningResult, GenerateGlobalPlanningResult as GeneratePlanningAllNavesResult };

export async function generatePlanningAllNaves(args: {
  weekStart: Date;
  replaceDraft?: boolean;
  planFrom?: PlanFrom;
  planFromAt?: Date;
  clearFutureDrafts?: boolean;
  /** Semanas publicadas posteriores que se confirmó rehacer (solo con `clearFutureDrafts`). */
  replacePublishedWeeks?: Date[];
  /** Filas de otras semanas que se van a sustituir: no cuentan. */
  excludeRowIds?: string[];
  /** Rehacer la semana aunque no quede nada que colocar (vacía lo que se sustituye). */
  allowNothingToPlace?: boolean;
  /** Instante real, el mismo para todas las semanas de un mismo job. */
  now?: Date;
}): Promise<GenerateGlobalPlanningResult> {
  const naves = await loadActiveNavesOrdered();
  const weekStart = getMondayOf(args.weekStart);

  const naveIds = naves.map((nave) => nave.id);
  const scope = await loadReplanScope({
    naveIds,
    weekStart,
    horizonDays: await planningHorizonDays(weekStart, naveIds),
    planFrom: args.planFrom,
    planFromAt: args.planFromAt,
    clearFutureDrafts: args.clearFutureDrafts,
    replacePublishedWeeks: args.replacePublishedWeeks,
    excludeRowIds: args.excludeRowIds,
    now: args.now,
  });

  await assertActiveNavesSchedulableTasksHaveOpenWorkOrder({
    naveIds,
    coveredHoursByTask: scope.coveredHoursByTask,
    now: scope.now,
  });
  await assertSchedulableTransportTasksHaveOperators({
    naveIds,
    coveredHoursByTask: scope.coveredHoursByTask,
    now: scope.now,
  });

  return generateGlobalPlanning({
    weekStart: args.weekStart,
    replaceDraft: args.replaceDraft,
    planFrom: args.planFrom,
    planFromAt: args.planFromAt,
    clearFutureDrafts: args.clearFutureDrafts,
    replacePublishedWeeks: args.replacePublishedWeeks,
    allowNothingToPlace: args.allowNothingToPlace,
    scope,
    naves: naves.map((nave) => ({ id: nave.id, codigo: nave.codigo })),
  });
}
