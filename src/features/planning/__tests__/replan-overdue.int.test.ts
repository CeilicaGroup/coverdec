import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanningJobStatus } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { publishPlanningAction, startPlanningJobAction } from "@/features/planning/actions";
import { countPendingPlanningHoursAll } from "@/features/planning/planning-horizon";
import { startTimer } from "@/features/time-tracking/actions";
import { useGreedySolver } from "@/test/integration/fake-solver";
import { buildWorld, createPlannableLamp, expectFail, loginAs, unwrap, type World } from "@/test/integration/world";
import {
  before,
  complete,
  day,
  expectNoOverlaps,
  from,
  generate,
  hours,
  inWeek,
  iso,
  logHours,
  NEXT,
  ofTask,
  PREV,
  rowsOf,
  runJob,
  S,
  setClock,
  taskOf,
} from "@/test/integration/replan";

// `after` necesita una petición real de Next: aquí se guarda el trabajo y se lanza a mano.
const { afterJobs } = vi.hoisted(() => ({ afterJobs: [] as Array<() => Promise<void>> }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (job: () => Promise<void>) => void afterJobs.push(job),
}));

const WEDNESDAY = day(S, 2);
const FRIDAY = day(S, 4);

// TELA 4 m²: CNC 3 h (Ana) → ENSAMBLAJE 4 h → PINTURA 1.6 h (Bea). Solo, cabe en dos días.
let world: World;
let lamp: Awaited<ReturnType<typeof createPlannableLamp>>;
let requests: ReturnType<typeof useGreedySolver>;

beforeEach(async () => {
  afterJobs.length = 0;
  requests = useGreedySolver();
  world = await buildWorld();
  lamp = await createPlannableLamp(world, { surfaceM2: 4 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const cnc = () => taskOf(lamp, "CNC").id;
const ensamblaje = () => taskOf(lamp, "ENSAMBLAJE").id;
const pintura = () => taskOf(lamp, "PINTURA").id;

/** S-1 se planifica a su hora y nadie hace nada. */
async function planPreviousWeek() {
  setClock(PREV);
  await generate(PREV);
  expect(hours(inWeek(await rowsOf(cnc()), PREV))).toBe(3);
}

describe("lo vencido y no hecho vuelve a planificarse", () => {
  it("una tarea de la semana pasada sin horas entra entera, desde hoy, y lo pasado queda como historia", async () => {
    await planPreviousWeek();
    const history = await rowsOf();
    setClock(WEDNESDAY);
    await generate(S, { planFromDate: iso(WEDNESDAY) });

    const rows = await rowsOf();
    expect(inWeek(rows, PREV)).toEqual(history);
    const current = inWeek(rows, S);
    expect(hours(ofTask(current, cnc()))).toBe(3);
    expect(hours(ofTask(current, ensamblaje()))).toBe(4);
    expect(hours(ofTask(current, pintura()))).toBe(1.75);
    expect(before(current, WEDNESDAY)).toEqual([]);
    const start = (id: string) => {
      const first = ofTask(current, id)[0]!;
      return first.date.getTime() + first.startSlot * 3_600_000;
    };
    expect(start(cnc())).toBeLessThan(start(ensamblaje()));
    expect(start(ensamblaje())).toBeLessThan(start(pintura()));
    expectNoOverlaps(rows);
  });

  it("con 1 de 3 h fichadas entran 2; lo completado no entra", async () => {
    await planPreviousWeek();
    setClock(day(PREV, 4));
    await logHours(world.users.ana.email, lamp, "CNC", PREV, 8, 1);
    setClock(WEDNESDAY);
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    expect(hours(inWeek(await rowsOf(cnc()), S))).toBe(2);

    await complete(world.users.ana.email, cnc());
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    expect(inWeek(await rowsOf(cnc()), S)).toEqual([]);
    expect(hours(inWeek(await rowsOf(ensamblaje()), S))).toBe(4);
  });

  it("un cronómetro abierto hoy descuenta hasta ahora, no hasta las 00:00", async () => {
    await planPreviousWeek();
    setClock(WEDNESDAY, 7);
    await loginAs(world.users.ana.email);
    unwrap(await startTimer({ projectId: lamp.projectId, lampId: lamp.lampId, taskId: cnc(), process: "CNC" }));
    setClock(WEDNESDAY, 9);
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    expect(hours(inWeek(await rowsOf(cnc()), S))).toBe(1);
  });

  it("planificar desde el viernes recoge lo vencido y conserva lo de hoy a jueves sin repetirlo", async () => {
    const big = await createPlannableLamp(world, { name: "Grande", surfaceM2: 14 }); // CNC 8 h, ENS 14 h
    setClock(S);
    await generate(S, { planFromDate: iso(S) });
    const initial = await rowsOf();
    expect(hours(before(ofTask(initial, cnc()), WEDNESDAY))).toBe(3);
    expect(from(before(initial, FRIDAY), WEDNESDAY).length).toBeGreaterThan(0);

    setClock(WEDNESDAY, 6);
    await generate(S, { planFromDate: iso(FRIDAY) });
    const rows = await rowsOf();
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const r of before(initial, FRIDAY)) expect(byId.get(r.id)).toEqual(r);
    for (const t of [...lamp.tasks, ...big.tasks]) {
      expect(hours(from(ofTask(rows, t.id), WEDNESDAY)), t.process).toBeLessThan(t.estimatedHours + 0.25);
    }
    expect(hours(from(ofTask(rows, cnc()), FRIDAY))).toBe(3);
    expectNoOverlaps(rows);
  });

  it("varias semanas con S-1 vencida: cada hora se coloca una sola vez entre S y las siguientes", async () => {
    await planPreviousWeek();
    const big = await createPlannableLamp(world, { name: "Grande", surfaceM2: 40 }); // CNC 21 h, ENS 40 h
    setClock(WEDNESDAY, 6);
    const horizon = { mode: { kind: "ALL_PROJECTS" as const }, planFromDate: iso(WEDNESDAY) };
    // La segunda vez sustituye los borradores posteriores, no los suma.
    for (const pass of ["primera", "segunda"]) {
      const job = await generate(S, horizon);
      expect(job.weeksGenerated).toBeGreaterThan(1);
      const rows = from(await rowsOf(), WEDNESDAY);
      expect(inWeek(rows, NEXT).length).toBeGreaterThan(0);
      for (const t of [...lamp.tasks, ...big.tasks]) {
        const planned = hours(ofTask(rows, t.id));
        expect(planned, `${pass} ${t.process}`).toBeGreaterThanOrEqual(t.estimatedHours - 1e-6);
        expect(planned, `${pass} ${t.process}`).toBeLessThan(t.estimatedHours + 0.25);
      }
      expectNoOverlaps(rows);
    }
  });

  it("varias semanas: solo avisa de lo que queda sin colocar al final, no de lo que pasó a la semana siguiente", async () => {
    const big = await createPlannableLamp(world, { name: "Grande", surfaceM2: 40 });
    setClock(WEDNESDAY, 6);
    const all = await generate(S, { mode: { kind: "ALL_PROJECTS" }, planFromDate: iso(WEDNESDAY) });
    expect(all.weeksGenerated).toBeGreaterThan(1);
    expect(all.totalUnscheduledHours).toBe(0);
    expect(all.warnings).toEqual([]);

    // Hasta S+1 no cabe todo: lo que queda es lo que no se ha colocado en ninguna semana.
    const until = await generate(S, {
      mode: { kind: "UNTIL_DATE", untilIso: iso(NEXT) },
      planFromDate: iso(WEDNESDAY),
    });
    expect(until.weeksGenerated).toBe(2);
    const rows = from(await rowsOf(), WEDNESDAY);
    const missing = [...lamp.tasks, ...big.tasks].reduce(
      (sum, t) => sum + Math.max(0, t.estimatedHours - hours(ofTask(rows, t.id))),
      0,
    );
    expect(missing).toBeGreaterThan(1);
    expect(until.totalUnscheduledHours).toBeGreaterThanOrEqual(missing - 1e-6);
    expect(until.totalUnscheduledHours).toBeLessThan(missing + 0.25 * 6);
    expect(new Set(until.warnings).size).toBe(until.warnings.length);
    expect(until.warnings.filter((w) => /sin asignar|aplazadas/.test(w)).length).toBeGreaterThan(0);
    // Ningún aviso de horas sin colocar para lo que sí acabó colocado.
    const label = { CNC: "CNC", ENSAMBLAJE: "Ensamblaje", PINTURA: "Pintura" } as Record<string, string>;
    for (const [project, tasks] of [["Hotel Test", lamp.tasks], ["Grande", big.tasks]] as const) {
      for (const t of tasks) {
        if (hours(ofTask(rows, t.id)) < t.estimatedHours - 1e-6) continue;
        const prefix = `${project} · Lámpara A · ${label[t.process]}:`;
        expect(until.warnings.filter((w) => w.startsWith(prefix)), prefix).toEqual([]);
      }
    }
  });

  it("regenerar solo S no duplica lo colocado en S+1 ni adelanta un proceso a su predecesor", async () => {
    await planPreviousWeek();
    setClock(WEDNESDAY);
    // S+1 se queda sin la pintura: sigue pendiente.
    useGreedySolver((r) => ({ ...r, assignments: r.assignments.filter((a) => a.process !== "PINTURA") }));
    await generate(NEXT);
    requests = useGreedySolver();
    const other = await createPlannableLamp(world, { name: "Nueva" });
    await generate(S, { planFromDate: iso(WEDNESDAY) });

    const current = inWeek(await rowsOf(), S);
    for (const t of other.tasks) expect(ofTask(current, t.id).length, t.process).toBeGreaterThan(0);
    for (const t of lamp.tasks) expect(ofTask(current, t.id), t.process).toEqual([]);
    expect(hours(inWeek(await rowsOf(cnc()), NEXT))).toBe(3);
  });

  it("generar una semana futura con un proceso vencido y el siguiente ya colocado antes avisa, no falla", async () => {
    setClock(S);
    await generate(S, { planFromDate: iso(S) });
    await prisma.planningAssignment.updateMany({ where: { taskId: ensamblaje() }, data: { date: day(S, 3) } });
    await prisma.planningAssignment.updateMany({ where: { taskId: pintura() }, data: { date: FRIDAY } });

    setClock(WEDNESDAY);
    const job = await generate(NEXT);
    expect(hours(inWeek(await rowsOf(cnc()), NEXT))).toBe(3);
    expect(inWeek(await rowsOf(ensamblaje()), NEXT)).toEqual([]);
    expect(job.warnings.join("\n")).toMatch(/CNC: .*regenera antes la semana en curso/);
  });
});

describe("el job no coloca en el pasado", () => {
  it.each([
    ["una fecha anterior a hoy", iso(S)],
    ["ninguna fecha", undefined],
  ])("con %s se planifica desde hoy", async (_name, planFromDate) => {
    setClock(WEDNESDAY);
    await generate(S, { planFromDate });
    const rows = await rowsOf();
    expect(rows.length).toBeGreaterThan(0);
    expect(before(rows, WEDNESDAY)).toEqual([]);
    for (const r of requests) expect(r.firstSchedulableDayIndex).toBe(2);
  });

  it("la cadena no baja el primer día por debajo de hoy en la semana en curso", async () => {
    setClock(S);
    await generate(S, { planFromDate: iso(S) });
    await complete(world.users.ana.email, cnc()); // su plan (lunes) acaba antes de hoy
    setClock(WEDNESDAY);
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    expect(requests.at(-1)!.firstSchedulableDayIndex).toBe(2);
    expect(hours(from(await rowsOf(ensamblaje()), WEDNESDAY))).toBe(4);
  });

  it("en sábado no laborable: una semana da el aviso de siempre; varias empiezan el lunes siguiente", async () => {
    setClock(day(S, 5), 10);
    const week = await runJob(S, { planFromDate: iso(S) });
    expect(week.status).toBe(PlanningJobStatus.FAILED);
    expect(week.error).toMatch(/ningún día laborable/);

    await generate(S, { mode: { kind: "ALL_PROJECTS" }, planFromDate: iso(S) });
    expect(inWeek(await rowsOf(), S)).toEqual([]);
    expect(hours(inWeek(await rowsOf(cnc()), NEXT))).toBe(3);
  });
});

describe("semana ya pasada", () => {
  it("regenerarla dice que ya ha pasado", async () => {
    await planPreviousWeek();
    const history = await rowsOf();
    setClock(WEDNESDAY);
    const job = await runJob(PREV, { planFromDate: iso(PREV) });
    expect(job.status).toBe(PlanningJobStatus.FAILED);
    expect(job.error).toBe("Esta semana ya ha pasado. Regenera la semana actual.");
    expect(await rowsOf()).toEqual(history);
  });

  it("varias semanas desde una pasada: lo publicado de la actual no pide confirmación; lo de después, sí", async () => {
    await planPreviousWeek();
    setClock(WEDNESDAY);
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    await loginAs(world.users.admin.email);
    unwrap(await publishPlanningAction({ weekStart: iso(S) }));
    const start = () =>
      startPlanningJobAction({ weekStart: iso(PREV), horizonMode: { kind: "MONTH" }, planFromDate: iso(PREV) });

    const { jobId } = unwrap(await start());
    await afterJobs[0]!();
    expect(await prisma.planningJob.findUniqueOrThrow({ where: { id: jobId! } })).toMatchObject({
      status: PlanningJobStatus.COMPLETED,
      error: null,
    });

    useGreedySolver((r) => ({ ...r, assignments: r.assignments.filter((a) => a.process === "CNC") }));
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    useGreedySolver();
    await generate(NEXT);
    await loginAs(world.users.admin.email);
    unwrap(await publishPlanningAction({ weekStart: iso(NEXT) }));
    expect(unwrap(await start())).toMatchObject({ jobId: null, publishedWeeks: [{ weekStart: iso(NEXT) }] });
  });
});

describe("secado", () => {
  it("una tarea completada la semana pasada sigue haciendo esperar a la siguiente", async () => {
    await prisma.processDefinition.update({ where: { code: "CNC" }, data: { waitHours: 120 } });
    setClock(day(PREV, 4), 6);
    useGreedySolver((r) => ({ ...r, assignments: r.assignments.filter((a) => a.process === "CNC") }));
    await generate(PREV, { planFromDate: iso(day(PREV, 4)) }); // viernes 0-3
    await complete(world.users.ana.email, cnc());
    setClock(S, 6);
    const asked = useGreedySolver();
    await generate(S, { planFromDate: iso(S) });
    // Viernes 11:00 + 120 h = miércoles 11:00.
    expect(asked[0]!.tasks.find((t) => t.process === "ENSAMBLAJE")!.minWeekQuarter).toBe(2 * 96 + 44);
  });
});

describe("la misma regla en las validaciones y el recuento", () => {
  it("lo vencido sin OT abierta se lista al generar", async () => {
    await planPreviousWeek();
    setClock(WEDNESDAY);
    // La OT se quedó sin la tarea (se borró y no se rehízo).
    await prisma.task.update({ where: { id: cnc() }, data: { workOrderId: null, workOrderSequence: null } });
    const job = await runJob(S, { planFromDate: iso(WEDNESDAY) });
    expect(job.status).toBe(PlanningJobStatus.FAILED);
    expect([job.error, ...job.warnings].join("\n")).toMatch(/sin OT abierta[\s\S]*CNC/);
  });

  it("lo vencido cuenta como pendiente en el horizonte; lo que aún no ha llegado, no", async () => {
    await planPreviousWeek();
    const pendingAt = async (now: Date) => {
      setClock(now);
      const naveIds = [world.naves.n1.id, world.naves.n2.id];
      return (await countPendingPlanningHoursAll({ naveIds, beforeWeekStart: S })).totalPendingHours;
    };
    expect(await pendingAt(PREV)).toBe(0);
    expect(await pendingAt(WEDNESDAY)).toBeCloseTo(8.6);
  });
});
