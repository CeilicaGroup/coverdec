import { loadActiveNavesOrdered } from "@/features/naves/active-naves";
import { assertActiveNavesSchedulableTasksHaveOpenWorkOrder } from "@/features/work-orders/require-for-planning";
import { assertSchedulableTransportTasksHaveOperators } from "@/features/projects/transport-operators";
import { getPriorPlanningAssignments } from "@/features/planning/prior-week-planning";
import { getMondayOf } from "@/lib/week";
import type { PlanFrom } from "@/features/planning/plan-from";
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
}): Promise<GenerateGlobalPlanningResult> {
  const naves = await loadActiveNavesOrdered();
  const weekStart = getMondayOf(args.weekStart);

  await assertActiveNavesSchedulableTasksHaveOpenWorkOrder({
    naveIds: naves.map((nave) => nave.id),
    weekStart,
    planFromAt: args.planFromAt,
  });

  const priorWeekAssignmentsByNave = new Map(
    await Promise.all(
      naves.map(async (nave) => [
        nave.id,
        await getPriorPlanningAssignments({
          naveId: nave.id,
          beforeWeekStart: weekStart,
          includeDraftPriorWeeks: true,
        }),
      ] as const),
    ),
  );

  await assertSchedulableTransportTasksHaveOperators({
    naveIds: naves.map((nave) => nave.id),
    weekStart,
    planFromAt: args.planFromAt,
    priorWeekAssignmentsByNave,
  });

  return generateGlobalPlanning({
    weekStart: args.weekStart,
    replaceDraft: args.replaceDraft,
    planFrom: args.planFrom,
    planFromAt: args.planFromAt,
    clearFutureDrafts: args.clearFutureDrafts,
    naves: naves.map((nave) => ({ id: nave.id, codigo: nave.codigo })),
  });
}
