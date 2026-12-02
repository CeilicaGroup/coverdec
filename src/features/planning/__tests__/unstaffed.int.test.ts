import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanningJobStatus } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { setAbsence } from "@/features/people/actions";
import { useGreedySolver } from "@/test/integration/fake-solver";
import { buildWorld, createPlannableLamp, loginAs, unwrap, type World } from "@/test/integration/world";
import {
  complete,
  day,
  generate,
  hours,
  inWeek,
  iso,
  NEXT,
  ofTask,
  rowsOf,
  runJob,
  S,
  setClock,
  taskOf,
} from "@/test/integration/replan";

// CNC solo lo hace Ana; ensamblaje, Ana o Bea; pintura, Bea.
let world: World;
let blocked: Awaited<ReturnType<typeof createPlannableLamp>>;
let free: Awaited<ReturnType<typeof createPlannableLamp>>;

const label = (project: string, process: string) => `${project} · Lámpara A · ${process}`;
const CHAIN = "sin asignar: espera a un proceso anterior que no tiene operario disponible";

beforeEach(async () => {
  useGreedySolver();
  world = await buildWorld();
  setClock(day(S, -3), 9); // viernes anterior: aún puede completar
  blocked = await createPlannableLamp(world, { name: "Hotel A" });
  free = await createPlannableLamp(world, { name: "Hotel B" });
  await complete(world.users.ana.email, taskOf(free, "CNC").id);
  setClock(S, 6);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function anaAway(until = day(S, 4)) {
  await loginAs(world.users.admin.email);
  unwrap(
    await setAbsence({
      personId: world.people.ana.id,
      date: iso(S),
      endDate: iso(until),
      mode: "range",
      reason: "Vacaciones",
    }),
  );
}

describe("una tarea sin nadie posible no tumba el planning", () => {
  it("si el único que la sabe hacer está ausente: ella y las que dependen quedan sin asignar y el resto se planifica", async () => {
    await anaAway();
    const job = await generate(S, { planFromDate: iso(S) });
    const rows = await rowsOf();
    for (const t of blocked.tasks) expect(ofTask(rows, t.id), t.process).toEqual([]);
    for (const t of free.tasks.filter((x) => x.process !== "CNC")) {
      expect(hours(ofTask(rows, t.id)), t.process).toBeGreaterThanOrEqual(t.estimatedHours);
    }
    expect(job.warnings).toEqual(
      expect.arrayContaining([
        `${label("Hotel A", "CNC")}: sin asignar: nadie con «CNC» puede esta semana (ANA: ausente o sin hueco)`,
        `${label("Hotel A", "Ensamblaje")}: ${CHAIN}`,
        `${label("Hotel A", "Pintura")}: ${CHAIN}`,
      ]),
    );
    expect(job.totalUnscheduledHours).toBeCloseTo(2 + 2 + 0.8);
  });

  it("si nadie de la nave tiene la especialidad, lo dice", async () => {
    await prisma.personSpecialty.deleteMany({ where: { process: "CNC", personId: world.people.ana.id } });
    const job = await generate(S, { planFromDate: iso(S) });
    expect(job.warnings).toContain(
      `${label("Hotel A", "CNC")}: sin asignar: nadie de la nave tiene la especialidad «CNC»`,
    );
    expect(hours(ofTask(await rowsOf(), taskOf(free, "PINTURA").id))).toBeGreaterThan(0);
  });

  it("si no cabe nada de nada, error claro y el planning queda como estaba", async () => {
    await generate(S, { planFromDate: iso(S) });
    await prisma.task.updateMany({ where: { lampId: free.lampId }, data: { isCompleted: true } });
    await anaAway();
    const before = await rowsOf();
    const job = await runJob(S, { planFromDate: iso(S) });
    expect(job.status).toBe(PlanningJobStatus.FAILED);
    expect(job.error).toBe(
      "No se ha podido generar planning: ninguna tarea pendiente tiene operario disponible esta semana.",
    );
    expect(job.warnings).toContain(
      `${label("Hotel A", "CNC")}: sin asignar: nadie con «CNC» puede esta semana (ANA: ausente o sin hueco)`,
    );
    expect(await rowsOf()).toEqual(before);
  });

  it("en varias semanas no avisa si a la siguiente sí hay alguien", async () => {
    await anaAway();
    const job = await generate(S, { mode: { kind: "ALL_PROJECTS" }, planFromDate: iso(S) });
    expect(job.weeksGenerated).toBeGreaterThan(1);
    expect(hours(inWeek(await rowsOf(taskOf(blocked, "CNC").id), NEXT))).toBe(2);
    expect(job.warnings.filter((w) => w.includes("sin asignar"))).toEqual([]);
    expect(job.totalUnscheduledHours).toBe(0);
  });
});
