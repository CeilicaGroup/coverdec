import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanningJobStatus, PlanningStatus, ProjectKind, TaskSystemKind } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { getMondayOf } from "@/lib/week";
import { createAdHocTask } from "@/features/ad-hoc/actions";
import { IMPREVISTAS_POOL_PROJECT_CODE } from "@/features/ad-hoc/imprevistas-pool";
import { publishPlanningAction, startPlanningJobAction } from "@/features/planning/actions";
import { generatePlanningAllNaves } from "@/features/planning/planning-all-naves";
import { generatePlanning } from "@/features/planning/service";
import { SOLVER_NO_CANDIDATE_PREFIX } from "@/features/planning/engine";
import type { SolveRequestPayload } from "@/features/planning/engine/solver-types";
import { createProject } from "@/features/projects/actions";
import {
  buildWorld,
  createPlannableLamp,
  expectFail,
  loginAs,
  unwrap,
  type World,
} from "@/test/integration/world";

// `after` necesita una petición real de Next: aquí se guarda el trabajo y se lanza a mano.
const { afterJobs } = vi.hoisted(() => ({ afterJobs: [] as Array<() => Promise<void>> }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (job: () => Promise<void>) => void afterJobs.push(job),
}));

const DAY_MS = 86_400_000;
// Semana que viene + 1: siempre futura, sin registros de horas dentro.
const WEEK = getMondayOf(new Date(Date.now() + 14 * DAY_MS));
const NEXT_WEEK = new Date(WEEK.getTime() + 7 * DAY_MS);
const WEEK_ISO = WEEK.toISOString().slice(0, 10);

let world: World;

beforeEach(async () => {
  afterJobs.length = 0;
  useSolver((response) => response);
  world = await buildWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface SolverResponse {
  assignments: Array<{
    taskId: string;
    personId: string;
    date: string;
    startSlot: number;
    endSlot: number;
    hours: number;
    process: string;
    isAfternoon: boolean;
  }>;
  warnings: Array<{ taskId: string; reason: string }>;
  unscheduledHours: number;
}

const realFetch = globalThis.fetch;

/** Una tarea por día, desde el lunes, para quien tenga la especialidad. */
function fakeSolve(payload: SolveRequestPayload): SolverResponse {
  const monday = new Date(`${payload.weekStart}T00:00:00.000Z`).getTime();
  const assignments = [...payload.tasks]
    .sort((a, b) => a.order - b.order)
    .map((task, day) => ({
      taskId: task.id,
      personId:
        task.ownerPersonId ??
        payload.people.find((p) => [...p.primary, ...p.fallback].includes(task.process))!.id,
      date: new Date(monday + day * DAY_MS).toISOString().slice(0, 10),
      startSlot: 0,
      endSlot: task.pendingHours,
      hours: task.pendingHours,
      process: task.process,
      isAfternoon: false,
    }));
  return { assignments, warnings: [], unscheduledHours: 0 };
}

/**
 * Solver falso en la frontera HTTP: aquí se prueba qué se guarda y qué no, no la optimización
 * (el solver real ya se prueba en planning.int.test). `alter` cambia su respuesta en cada llamada.
 */
function useSolver(alter: (response: SolverResponse, call: number) => SolverResponse | Response) {
  let call = 0;
  return vi
    .spyOn(globalThis, "fetch")
    .mockClear()
    .mockImplementation(async (input, init) => {
      if (!String(input).endsWith("/solve")) return realFetch(input, init);
      call += 1;
      const response = alter(fakeSolve(JSON.parse(String(init!.body))), call);
      return response instanceof Response ? response : Response.json(response);
    });
}

const solverDown = () => new Response("caído", { status: 500 });

/** Foto completa: incluye status, publishedAt, updatedAt e ids de las asignaciones. */
async function snapshot() {
  return {
    plannings: await prisma.planning.findMany({ orderBy: { id: "asc" } }),
    assignments: await prisma.planningAssignment.findMany({ orderBy: { id: "asc" } }),
  };
}

const generators = {
  "nave única": (weekStart: Date) =>
    generatePlanning({ naveId: world.naves.n1.id, weekStart, planFrom: "WEEK_START" }),
  global: (weekStart: Date) =>
    generatePlanningAllNaves({ weekStart, planFrom: "WEEK_START", planFromAt: weekStart }),
};

interface Failure {
  name: string;
  error: RegExp;
  alter: (response: SolverResponse) => SolverResponse | Response;
}

const writeFailure: Failure = {
  name: "falla la propia escritura",
  error: /Foreign key constraint/,
  alter: (r) => ({
    ...r,
    assignments: r.assignments.map((a) => ({ ...a, personId: "no-existe" })),
  }),
};

const failures: Failure[] = [
  { name: "el solver falla", error: /error 500/, alter: solverDown },
  {
    name: "no hay operario candidato",
    error: /faltan operarios o capacidad/,
    alter: (r) => ({
      ...r,
      assignments: [],
      warnings: [
        { taskId: r.assignments[0]!.taskId, reason: `${SOLVER_NO_CANDIDATE_PREFIX}sin operarios` },
      ],
    }),
  },
  {
    name: "hay capacidad insuficiente",
    error: /capacidad insuficiente/,
    alter: (r) => ({ ...r, assignments: [], unscheduledHours: 5 }),
  },
  {
    name: "una tarea sale con dos operarios",
    error: /más operarios de los permitidos/,
    alter: (r) => {
      const { ana, bea } = world.people;
      const first = r.assignments[0]!;
      const otherId = first.personId === ana.id ? bea.id : ana.id;
      return { ...r, assignments: [...r.assignments, { ...first, personId: otherId }] };
    },
  },
  writeFailure,
];

describe.each(["nave única", "global"] as const)(
  "una regeneración fallida no toca el planning (%s)",
  (route) => {
    beforeEach(async () => {
      await createPlannableLamp(world);
      await generators[route](WEEK);
      await loginAs(world.users.admin.email);
      unwrap(await publishPlanningAction({ weekStart: WEEK_ISO }));
    });

    it.each(failures)("si $name, la semana publicada queda idéntica", async ({ error, alter }) => {
      const before = await snapshot();
      expect(before.assignments.length).toBeGreaterThan(0);
      for (const p of before.plannings) {
        expect(p.status).toBe(PlanningStatus.PUBLISHED);
        expect(p.publishedAt).not.toBeNull();
      }

      const solver = useSolver(alter);
      await expect(generators[route](WEEK)).rejects.toThrow(error);

      expect(solver).toHaveBeenCalled(); // el fallo llega con el motor ya cargado
      expect(await snapshot()).toEqual(before);
    });

    it("si va bien, sustituye las asignaciones y deja el planning en borrador", async () => {
      const before = await snapshot();
      await generators[route](WEEK);
      const after = await snapshot();

      expect(after.plannings.map((p) => p.id)).toEqual(before.plannings.map((p) => p.id));
      for (const p of after.plannings) {
        expect(p.status).toBe(PlanningStatus.DRAFT);
        expect(p.publishedAt).toBeNull();
      }
      const beforeIds = new Set(before.assignments.map((a) => a.id));
      expect(after.assignments.filter((a) => beforeIds.has(a.id))).toEqual([]);
      const total = (rows: typeof after.assignments) => rows.reduce((sum, a) => sum + a.hours, 0);
      expect(total(after.assignments)).toBeCloseTo(total(before.assignments));
    });
  },
);

describe("planning de varias semanas: borradores posteriores", () => {
  let adHocId: string;

  beforeEach(async () => {
    // Dato de producción creado por la migración 20260704120001 (el TRUNCATE lo borra).
    await prisma.project.create({
      data: {
        code: IMPREVISTAS_POOL_PROJECT_CODE,
        name: "Pool de imprevistas",
        isBillable: false,
        isActive: true,
        kind: ProjectKind.IMPREVISTAS,
      },
    });
    await createPlannableLamp(world);
    const project = unwrap(
      await createProject({ name: "Mantenimiento", kind: ProjectKind.PRODUCCION, isBillable: false }),
    );
    unwrap(
      await createAdHocTask({
        projectId: project.id,
        personIds: [world.people.ana.id],
        estimatedHours: 2,
        notes: "Rehacer embalaje",
        internalNotes: "Golpe en transporte",
      }),
    );
    const adHoc = await prisma.task.findFirstOrThrow({ where: { systemKind: TaskSystemKind.AD_HOC } });
    adHocId = adHoc.id;
    // La lámpara y la imprevista están ya en un borrador de la semana siguiente.
    await generators.global(NEXT_WEEK);
    expect(await plannedTaskIds(NEXT_WEEK)).toContain(adHocId);
    await loginAs(world.users.admin.email);
  });

  /** Tareas con asignación en la semana que empieza en `weekStart`. */
  async function plannedTaskIds(weekStart: Date): Promise<string[]> {
    const rows = await prisma.planningAssignment.findMany({
      where: { date: { gte: weekStart, lt: new Date(weekStart.getTime() + 7 * DAY_MS) } },
    });
    return rows.map((r) => r.taskId);
  }

  const start = (kind: "WEEK" | "MONTH" = "MONTH") =>
    startPlanningJobAction({ weekStart: WEEK_ISO, horizonMode: { kind } });

  async function runJob(kind: "WEEK" | "MONTH" = "MONTH") {
    const { jobId } = unwrap(await start(kind));
    expect(afterJobs).toHaveLength(1);
    await afterJobs[0]!();
    return prisma.planningJob.findUniqueOrThrow({ where: { id: jobId! } });
  }

  it.each([failures[0]!, writeFailure])(
    "si en la primera semana $name, los borradores posteriores quedan idénticos",
    async ({ alter }) => {
      const before = await snapshot();
      useSolver(alter);

      expect((await runJob()).status).toBe(PlanningJobStatus.FAILED);
      expect(await snapshot()).toEqual(before);
    },
  );

  it("si el job ni siquiera arranca, los borradores posteriores quedan idénticos", async () => {
    await prisma.planningJob.create({
      data: { status: PlanningJobStatus.RUNNING, horizonMode: { kind: "WEEK" }, weekStart: WEEK },
    });
    const before = await snapshot();

    expect(expectFail(await start())).toMatch(/Ya hay un planning en proceso/);
    expect(await snapshot()).toEqual(before);
  });

  it("si va bien, los borradores posteriores no cuentan como planificados y desaparecen", async () => {
    expect((await runJob()).status).toBe(PlanningJobStatus.COMPLETED);

    const tasks = await prisma.task.findMany({ select: { id: true } });
    expect(tasks.map((t) => t.id)).toContain(adHocId);
    expect(new Set(await plannedTaskIds(WEEK))).toEqual(new Set(tasks.map((t) => t.id)));
    expect(await prisma.planning.count({ where: { weekStart: { gt: WEEK } } })).toBe(0);
  });

  it("si falla la segunda semana, la primera se guarda sin borradores viejos que la contradigan", async () => {
    useSolver((r, call) =>
      call === 1
        ? {
            ...r,
            assignments: r.assignments.filter((a) => a.process !== "PINTURA"),
            unscheduledHours: 1,
          }
        : solverDown(),
    );

    expect((await runJob()).status).toBe(PlanningJobStatus.FAILED);
    expect(await plannedTaskIds(WEEK)).toContain(adHocId);
    expect(await prisma.planning.count({ where: { weekStart: { gt: WEEK } } })).toBe(0);
  });

  it("generar solo una semana no borra los borradores posteriores ni duplica lo que ya está en ellos", async () => {
    const before = await snapshot();
    // Todo está colocado en la semana siguiente: aquí no queda nada.
    const nothing = await runJob("WEEK");
    expect(nothing.status).toBe(PlanningJobStatus.FAILED);
    expect(nothing.error).toMatch(/ya está cubierto en otras semanas/);
    expect(await snapshot()).toEqual(before);

    afterJobs.length = 0;
    const { tasks } = await createPlannableLamp(world, { name: "Nueva" });
    await loginAs(world.users.admin.email);
    expect((await runJob("WEEK")).status).toBe(PlanningJobStatus.COMPLETED);
    expect((await snapshot()).assignments).toEqual(expect.arrayContaining(before.assignments));
    expect(new Set(await plannedTaskIds(WEEK))).toEqual(new Set(tasks.map((t) => t.id)));
  });
});
