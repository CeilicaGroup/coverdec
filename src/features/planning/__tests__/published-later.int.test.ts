import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanningJobStatus, PlanningStatus } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { isoWeek } from "@/lib/week";
import { publishPlanningAction, startPlanningJobAction } from "@/features/planning/actions";
import { setWorkOrderExecutors } from "@/features/work-orders/set-work-order-executors";
import { useGreedySolver } from "@/test/integration/fake-solver";
import { buildWorld, createPlannableLamp, loginAs, unwrap, type World } from "@/test/integration/world";
import { day, generate, hours, inWeek, iso, NEXT, rowsOf, S, setClock, taskOf } from "@/test/integration/replan";

// `after` necesita una petición real de Next: aquí se guarda el trabajo y se lanza a mano.
const { afterJobs } = vi.hoisted(() => ({ afterJobs: [] as Array<() => Promise<void>> }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (job: () => Promise<void>) => void afterJobs.push(job),
}));

const AFTER_NEXT = day(NEXT, 7);
let world: World;
let lamp: Awaited<ReturnType<typeof createPlannableLamp>>;

beforeEach(async () => {
  afterJobs.length = 0;
  useGreedySolver();
  world = await buildWorld();
  // 40 m²: CNC 21 h + ENSAMBLAJE 40 h + PINTURA 16 h, más de una semana.
  lamp = await createPlannableLamp(world, { surfaceM2: 40 });
  await loginAs(world.users.admin.email);
  unwrap(
    await setWorkOrderExecutors({
      workOrderId: lamp.workOrderIdByProcess.ENSAMBLAJE!,
      personIds: [world.people.bea.id, world.people.ana.id],
    }),
  );
  setClock(S, 6);
  await generate(S, { mode: { kind: "ALL_PROJECTS" }, planFromDate: iso(S) });
  await publish(NEXT);
  // El jueves de S: se regenera la semana en curso con lo de S+1 ya publicado.
  setClock(day(S, 3), 6);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function publish(week: Date) {
  await loginAs(world.users.admin.email);
  unwrap(await publishPlanningAction({ weekStart: iso(week) }));
}

async function snapshot() {
  return {
    plannings: await prisma.planning.findMany({ orderBy: { id: "asc" } }),
    rows: await prisma.planningAssignment.findMany({ orderBy: { id: "asc" } }),
  };
}

const start = (confirmPublishedWeeks?: string[]) =>
  startPlanningJobAction({
    weekStart: iso(S),
    horizonMode: { kind: "ALL_PROJECTS" },
    planFromDate: iso(day(S, 3)),
    confirmPublishedWeeks,
  });

const asked = (...weeks: Date[]) => ({
  jobId: null,
  publishedWeeks: weeks.map((w) => ({ weekStart: iso(w), ...isoWeek(w) })),
});

async function runStarted(jobId: string | null) {
  expect(jobId).not.toBeNull();
  expect(afterJobs).toHaveLength(1);
  await afterJobs[0]!();
  return prisma.planningJob.findUniqueOrThrow({ where: { id: jobId! } });
}

describe("regenerar con semanas posteriores publicadas", () => {
  it("sin confirmar devuelve las semanas que volverían a borrador y no toca nada (cancelar)", async () => {
    const before = await snapshot();
    expect(unwrap(await start())).toEqual(asked(NEXT));
    expect(afterJobs).toHaveLength(0);
    expect(await prisma.planningJob.count({ where: { status: PlanningJobStatus.PENDING } })).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  it("al confirmar se regeneran en borrador, con los operarios elegidos y sin horas de más", async () => {
    const job = await runStarted(unwrap(await start([iso(NEXT)])).jobId);
    expect(job.error).toBeNull();
    expect(job.status).toBe(PlanningJobStatus.COMPLETED);
    const plannings = await prisma.planning.findMany({ where: { weekStart: { gt: S } } });
    expect(plannings.length).toBeGreaterThan(0);
    for (const p of plannings) {
      expect(p.status).toBe(PlanningStatus.DRAFT);
      expect(p.publishedAt).toBeNull();
    }
    // De hoy (jueves) en adelante, cada tarea una sola vez; lo de lunes a miércoles es historia.
    const rows = (await rowsOf()).filter((r) => r.date >= day(S, 3));
    for (const t of lamp.tasks) {
      const own = rows.filter((r) => r.taskId === t.id);
      const once = t.process === "ENSAMBLAJE" ? own.filter((r) => r.personId === world.people.bea.id) : own;
      expect(hours(once), t.process).toBeLessThan(t.estimatedHours + 0.25);
    }
    const ens = rows.filter((r) => r.taskId === taskOf(lamp, "ENSAMBLAJE").id && r.date >= day(S, 3));
    const of = (personId: string) => ens.filter((r) => r.personId === personId).map((r) => `${iso(r.date)} ${r.startSlot}-${r.endSlot}`);
    expect(of(world.people.bea.id).length).toBeGreaterThan(0);
    expect(of(world.people.ana.id)).toEqual(of(world.people.bea.id));
    expect(hours(inWeek(rows, NEXT))).toBeGreaterThan(0);
  });

  it("si el cálculo falla, todo queda como estaba, también la semana publicada", async () => {
    const before = await snapshot();
    useGreedySolver(() => new Response("caído", { status: 500 }));
    const job = await runStarted(unwrap(await start([iso(NEXT)])).jobId);
    expect(job.status).toBe(PlanningJobStatus.FAILED);
    expect(await snapshot()).toEqual(before);
  });

  it("la confirmación solo cubre las semanas listadas: si se publica otra, se vuelve a pedir", async () => {
    setClock(S, 6);
    await createPlannableLamp(world, { name: "Otra" });
    await generate(AFTER_NEXT);
    await publish(AFTER_NEXT);
    setClock(day(S, 3), 6);
    expect(unwrap(await start([iso(NEXT)]))).toEqual(asked(NEXT, AFTER_NEXT));
    expect(afterJobs).toHaveLength(0);
  });

  it("si se publica otra después de confirmar y antes de calcular, el job no la toca y pide volver a generar", async () => {
    setClock(S, 6);
    await createPlannableLamp(world, { name: "Otra" });
    await generate(AFTER_NEXT); // en borrador: no hay que confirmarla
    setClock(day(S, 3), 6);
    const { jobId } = unwrap(await start([iso(NEXT)]));
    await publish(AFTER_NEXT);
    const before = await snapshot();
    const job = await runStarted(jobId);
    expect(job.status).toBe(PlanningJobStatus.FAILED);
    expect(job.error).toBe(
      "Se ha publicado otra semana posterior mientras tanto. Vuelve a generar para confirmarla.",
    );
    expect(await snapshot()).toEqual(before);
  });
});
