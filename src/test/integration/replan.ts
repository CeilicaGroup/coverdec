import { expect, vi } from "vitest";
import { ElementTypology, PlanningJobStatus, ProjectKind, type PlanningAssignment } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { getMondayOf } from "@/lib/week";
import type { PlanningHorizonMode } from "@/features/planning/planning-horizon-schema";
import { executePlanningJob, startPlanningJob } from "@/features/planning/planning-job";
import { createLamp, createProject, setLampApprovedForPlanning } from "@/features/projects/actions";
import { completeTask, createManualEntry } from "@/features/time-tracking/actions";
import { autoGroupIdenticalTasks } from "@/features/work-orders/actions";
import { loginAs, unwrap, type World } from "./world";

// Replanificar con el tiempo pasando: S-1 (ya pasada), S (en curso) y S+1, con el reloj falso.
const DAY_MS = 86_400_000;
export const S = getMondayOf(new Date(Date.now() + 28 * DAY_MS));
export const PREV = new Date(S.getTime() - 7 * DAY_MS);
export const NEXT = new Date(S.getTime() + 7 * DAY_MS);

/** Día `offset` (0 = lunes) de la semana. */
export const day = (week: Date, offset: number) => new Date(week.getTime() + offset * DAY_MS);
export const iso = (date: Date) => date.toISOString().slice(0, 10);

/** Pone el reloj a esa hora (UTC) de ese día. */
export function setClock(date: Date, hour = 7): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(date.getTime() + hour * 3_600_000));
}

/** «Generar» de la pantalla, como en producción: todas las naves, por el job. */
export async function runJob(
  week: Date,
  opts: { mode?: PlanningHorizonMode; planFromDate?: string } = {},
) {
  const jobId = await startPlanningJob({
    weekStart: iso(week),
    horizonMode: opts.mode ?? { kind: "WEEK" },
    planFromDate: opts.planFromDate,
  });
  await executePlanningJob(jobId);
  const job = await prisma.planningJob.findUniqueOrThrow({ where: { id: jobId } });
  const result = job.result as unknown as {
    warnings: string[];
    weeksGenerated: number;
    totalUnscheduledHours: number;
  };
  return { status: job.status, error: job.error, ...result };
}

/** El job debe acabar bien. */
export async function generate(week: Date, opts: Parameters<typeof runJob>[1] = {}) {
  const job = await runJob(week, opts);
  expect([job.error, ...(job.error ? job.warnings : [])]).toEqual([null]);
  expect(job.status).toBe(PlanningJobStatus.COMPLETED);
  return job;
}

export async function rowsOf(taskId?: string): Promise<PlanningAssignment[]> {
  return prisma.planningAssignment.findMany({
    where: taskId ? { taskId } : {},
    orderBy: [{ date: "asc" }, { startSlot: "asc" }, { personId: "asc" }, { id: "asc" }],
  });
}

export const inWeek = (rows: PlanningAssignment[], week: Date) =>
  rows.filter((r) => r.date >= week && r.date < new Date(week.getTime() + 7 * DAY_MS));
export const from = (rows: PlanningAssignment[], date: Date) => rows.filter((r) => r.date >= date);
export const before = (rows: PlanningAssignment[], date: Date) => rows.filter((r) => r.date < date);
export const ofTask = (rows: PlanningAssignment[], taskId: string) => rows.filter((r) => r.taskId === taskId);
export const hours = (rows: PlanningAssignment[]) => rows.reduce((sum, r) => sum + r.hours, 0);
export const people = (rows: PlanningAssignment[]) => [...new Set(rows.map((r) => r.personId))].sort();

export function expectNoOverlaps(rows: PlanningAssignment[]): void {
  for (const [i, a] of rows.entries()) {
    for (const b of rows.slice(i + 1)) {
      if (a.personId !== b.personId || a.date.getTime() !== b.date.getTime()) continue;
      expect(a.startSlot < b.endSlot && b.startSlot < a.endSlot, `solape el ${iso(a.date)}`).toBe(false);
    }
  }
}

/** Lámparas TELA aprobadas y agrupadas en la misma tanda: una OT por proceso para todas. */
export async function lampsInSameWorkOrders(world: World, names: string[], surfaceM2 = 2) {
  await loginAs(world.users.admin.email);
  const lamps: Array<{ projectId: string; lampId: string }> = [];
  for (const name of names) {
    const project = unwrap(await createProject({ name, kind: ProjectKind.PRODUCCION, isBillable: true }));
    const lamp = unwrap(
      await createLamp({
        projectId: project.id,
        name: "Lámpara",
        elements: [{ typology: ElementTypology.TELA, elementTypeId: world.tela.id, surfaceM2, units: 1 }],
      }),
    );
    unwrap(await setLampApprovedForPlanning({ lampId: lamp.id, isApprovedForPlanning: true }));
    lamps.push({ projectId: project.id, lampId: lamp.id });
  }
  unwrap(await autoGroupIdenticalTasks());
  return Promise.all(
    lamps.map(async (lamp) => ({
      ...lamp,
      tasks: await prisma.task.findMany({ where: { lampId: lamp.lampId }, orderBy: { order: "asc" } }),
    })),
  );
}

interface LampRef {
  projectId: string;
  lampId: string;
  tasks: Array<{ id: string; process: string; workOrderId: string | null }>;
}

export const taskOf = (lamp: LampRef, process: string) => lamp.tasks.find((t) => t.process === process)!;

/** El operario ficha a mano esas horas, ya pasadas. */
export async function logHours(email: string, lamp: LampRef, process: string, date: Date, hour: number, h: number) {
  await loginAs(email);
  unwrap(
    await createManualEntry({
      projectId: lamp.projectId,
      lampId: lamp.lampId,
      taskId: taskOf(lamp, process).id,
      process,
      startedAt: new Date(date.getTime() + hour * 3_600_000).toISOString(),
      hours: h,
    }),
  );
}

export async function complete(email: string, taskId: string) {
  await loginAs(email);
  unwrap(await completeTask({ taskId }));
}
