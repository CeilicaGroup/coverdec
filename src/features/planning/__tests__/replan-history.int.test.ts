import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanningJobStatus, PlanningStatus, ProjectKind } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { createAdHocTask } from "@/features/ad-hoc/actions";
import { IMPREVISTAS_POOL_PROJECT_CODE } from "@/features/ad-hoc/imprevistas-pool";
import { publishPlanningAction } from "@/features/planning/actions";
import { setAbsence } from "@/features/people/actions";
import { setWorkOrderExecutors } from "@/features/work-orders/set-work-order-executors";
import { useGreedySolver, type SolverResponse } from "@/test/integration/fake-solver";
import { buildWorld, createPlannableLamp, loginAs, unwrap, type World } from "@/test/integration/world";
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
  lampsInSameWorkOrders,
  logHours,
  NEXT,
  ofTask,
  people,
  PREV,
  rowsOf,
  runJob,
  S,
  setClock,
  taskOf,
} from "@/test/integration/replan";

const realFetch = globalThis.fetch;
const MONDAY = S;
const TUESDAY = day(S, 1);
const WEDNESDAY = day(S, 2);
const FRIDAY = day(S, 4);

let world: World;
let ana: string;
let bea: string;

beforeEach(async () => {
  useGreedySolver();
  world = await buildWorld();
  ana = world.people.ana.id;
  bea = world.people.bea.id;
  // Sin pintura: CNC (Ana) → ENSAMBLAJE (Ana o Bea); así Bea queda libre para reforzar.
  await prisma.elementTypeProcess.deleteMany({ where: { process: "PINTURA" } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Lamps = Awaited<ReturnType<typeof lampsInSameWorkOrders>>;
const ens = (lamp: Lamps[number]) => taskOf(lamp, "ENSAMBLAJE");

/** Lámparas con el CNC hecho: queda una OT de ensamblaje con una tarea por lámpara. */
async function assemblyOnly(names: string[], surfaceM2 = 2): Promise<Lamps> {
  const lamps = await lampsInSameWorkOrders(world, names, surfaceM2);
  for (const lamp of lamps) await complete(world.users.ana.email, taskOf(lamp, "CNC").id);
  return lamps;
}

async function choose(lamp: Lamps[number], personIds: string[]) {
  await loginAs(world.users.admin.email);
  return unwrap(await setWorkOrderExecutors({ workOrderId: ens(lamp).workOrderId!, personIds }));
}

async function absent(personId: string, start: Date, end: Date) {
  await loginAs(world.users.admin.email);
  unwrap(await setAbsence({ personId, date: iso(start), endDate: iso(end), mode: "range", reason: "Vacaciones" }));
}

async function publish(week: Date) {
  await loginAs(world.users.admin.email);
  unwrap(await publishPlanningAction({ weekStart: iso(week) }));
  const plannings = await prisma.planning.findMany({ where: { weekStart: week } });
  expect(plannings.map((p) => p.status)).toEqual([PlanningStatus.PUBLISHED, PlanningStatus.PUBLISHED]);
}

/** Dato de producción creado por la migración 20260704120001 (el TRUNCATE lo borra). */
async function adHocPool() {
  await prisma.project.create({
    data: {
      code: IMPREVISTAS_POOL_PROJECT_CODE,
      name: "Pool de imprevistas",
      isBillable: false,
      isActive: true,
      kind: ProjectKind.IMPREVISTAS,
    },
  });
}

const slots = (rows: Awaited<ReturnType<typeof rowsOf>>, personId: string) =>
  rows.filter((r) => r.personId === personId).map((r) => `${iso(r.date)} ${r.startSlot}-${r.endSlot}`);

describe("regenerar solo borra lo que se regenera", () => {
  it("lo pasado de las dos naves queda intacto y no va al solver", async () => {
    const [lamp] = await assemblyOnly(["Hotel A"], 20);
    await prisma.elementTypologyNave.updateMany({ data: { defaultNaveId: world.naves.n2.id } });
    const other = await createPlannableLamp(world, { name: "Nave 2", surfaceM2: 20 });
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    const initial = await rowsOf();
    expect(people(initial)).toEqual([ana, world.people.carl.id].sort());

    setClock(WEDNESDAY, 6);
    const requests = useGreedySolver();
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    const rows = await rowsOf();
    expect(before(rows, WEDNESDAY)).toEqual(before(initial, WEDNESDAY));
    expect(requests[0]!.fixedAssignments).toEqual([]);
    expect(hours(from(ofTask(rows, ens(lamp!).id), WEDNESDAY))).toBe(20);
    const [cnc] = other.tasks;
    expect(cnc!.estimatedHours).toBe(11);
    expect(hours(from(ofTask(rows, cnc!.id), WEDNESDAY))).toBe(11);
    expectNoOverlaps(from(rows, WEDNESDAY));
    await publish(S);
  });

  it("si solo queda lo manual conservado no es un error", async () => {
    await assemblyOnly(["Hotel A"], 4);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    // Override que no viene de la elección de operarios de una OT: es manual de verdad.
    await prisma.planningAssignment.updateMany({ data: { isOverride: true } });
    const initial = await rowsOf();
    expect(people(initial)).toEqual([ana]);
    await generate(S, { planFromDate: iso(MONDAY) });
    expect(await rowsOf()).toEqual(initial);
    await publish(S);
  });
});

describe("el historial de una OT no impide replanificar lo pendiente", () => {
  /** OT de dos tareas planificada con Ana el lunes: Bea la sustituye y acaba la primera; Ana apenas empieza la otra. */
  async function substitution(): Promise<Lamps> {
    const lamps = await assemblyOnly(["Hotel A", "Hotel B"]);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    expect(people(await rowsOf())).toEqual([ana]);
    setClock(TUESDAY, 18);
    await logHours(world.users.bea.email, lamps[0]!, "ENSAMBLAJE", MONDAY, 8, 2);
    await complete(world.users.bea.email, ens(lamps[0]!).id);
    await logHours(world.users.ana.email, lamps[1]!, "ENSAMBLAJE", TUESDAY, 8, 0.5);
    return lamps;
  }

  it("sustituto en media OT: lo pendiente va a quien más horas lleva, con aviso, y se puede publicar", async () => {
    const [a, b] = await substitution();
    setClock(WEDNESDAY, 6);
    const job = await generate(S, { planFromDate: iso(WEDNESDAY) });
    const pending = from(await rowsOf(ens(b!).id), WEDNESDAY);
    expect(people(pending)).toEqual([bea]);
    expect(hours(pending)).toBe(1.5);
    expect(from(await rowsOf(ens(a!).id), WEDNESDAY)).toEqual([]);
    expect(job.warnings.join("\n")).toMatch(/OT.*BEA/);
    await publish(S);
  });

  it("si quien más horas lleva no tiene hueco esa semana, va al siguiente, con aviso", async () => {
    const [, b] = await substitution();
    setClock(WEDNESDAY, 6);
    await absent(bea, WEDNESDAY, FRIDAY);
    const job = await generate(S, { planFromDate: iso(WEDNESDAY) });
    const pending = from(await rowsOf(ens(b!).id), WEDNESDAY);
    expect(people(pending)).toEqual([ana]);
    expect(hours(pending)).toBe(1.5);
    expect(job.warnings.join("\n")).toMatch(/OT.*BEA.*ANA/);
  });

  it("si quien la llevaba ya no está activo, va a otro con la especialidad", async () => {
    const [, b] = await substitution();
    setClock(WEDNESDAY, 6);
    await prisma.person.update({ where: { id: bea }, data: { isActive: false } });
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    expect(people(from(await rowsOf(ens(b!).id), WEDNESDAY))).toEqual([ana]);
  });

  it("el elegido a mano que no está disponible no se sustituye: aviso y se planifica el resto", async () => {
    const [a, b] = await substitution();
    const [other] = await assemblyOnly(["Hotel C"]);
    setClock(WEDNESDAY, 6);
    await choose(b!, [bea]);
    await absent(bea, WEDNESDAY, FRIDAY);
    const job = await generate(S, { planFromDate: iso(WEDNESDAY) });
    const rows = from(await rowsOf(), WEDNESDAY);
    expect(ofTask(rows, ens(a!).id)).toEqual([]);
    expect(ofTask(rows, ens(b!).id)).toEqual([]);
    expect(people(ofTask(rows, ens(other!).id))).toEqual([ana]);
    expect(job.warnings.join("\n")).toMatch(/OT.*BEA.*no está disponible/);

    // Aunque no quede nada más que planificar, sigue siendo un aviso.
    await complete(world.users.ana.email, ens(other!).id);
    const alone = await generate(S, { planFromDate: iso(WEDNESDAY) });
    expect(alone.warnings.join("\n")).toMatch(/OT.*BEA.*no está disponible/);
  });

  it("varias semanas: si el elegido vuelve la semana siguiente, no se avisa de que no está", async () => {
    const [, b] = await substitution();
    setClock(WEDNESDAY, 6);
    await choose(b!, [bea]);
    await absent(bea, WEDNESDAY, FRIDAY);
    const job = await generate(S, { mode: { kind: "ALL_PROJECTS" }, planFromDate: iso(WEDNESDAY) });
    expect(people(inWeek(await rowsOf(ens(b!).id), NEXT))).toEqual([bea]);
    expect(job.warnings.join("\n")).not.toMatch(/no está disponible/);

    // Ausente todo el horizonte: el aviso sigue.
    await absent(bea, NEXT, day(NEXT, 7 * 30));
    const never = await generate(S, { mode: { kind: "ALL_PROJECTS" }, planFromDate: iso(WEDNESDAY) });
    expect(never.warnings.join("\n")).toMatch(/OT.*BEA.*no está disponible/);
  });

  it("una OT con chapas (dos a la vez) y fichajes de ambos se replanifica para los dos", async () => {
    await prisma.elementTypeProcess.updateMany({ where: { process: "ENSAMBLAJE" }, data: { requiredWorkers: 2 } });
    const [a, b] = await assemblyOnly(["Hotel A", "Hotel B"], 4);
    setClock(PREV, 6);
    await generate(PREV);
    expect(people(await rowsOf(ens(a!).id))).toEqual([ana, bea].sort());
    setClock(day(PREV, 4));
    await logHours(world.users.ana.email, a!, "ENSAMBLAJE", PREV, 8, 1.5);
    await logHours(world.users.bea.email, a!, "ENSAMBLAJE", PREV, 8, 0.5);
    await logHours(world.users.ana.email, b!, "ENSAMBLAJE", day(PREV, 1), 8, 0.5);
    await logHours(world.users.bea.email, b!, "ENSAMBLAJE", day(PREV, 1), 8, 1);

    setClock(WEDNESDAY, 6);
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    for (const [task, pending] of [[ens(a!), 2], [ens(b!), 2.5]] as const) {
      const rows = inWeek(await rowsOf(task.id), S);
      expect(people(rows)).toEqual([ana, bea].sort());
      expect(hours(rows)).toBe(pending * 2);
      expect(slots(rows, ana)).toEqual(slots(rows, bea));
    }
    await publish(S);
  });
});

describe("OT de dos operarios", () => {
  it("con una tarea completada se regenera y se publica", async () => {
    const [a, b] = await assemblyOnly(["Hotel A", "Hotel B"]);
    await choose(a!, [ana, bea]);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    const initial = await rowsOf();
    expect(people(ofTask(initial, ens(b!).id))).toEqual([ana, bea].sort());
    setClock(MONDAY, 12);
    await complete(world.users.ana.email, ens(a!).id);

    await generate(S, { planFromDate: iso(MONDAY) });
    const pending = ofTask(await rowsOf(), ens(b!).id);
    expect(slots(pending, ana)).toEqual(slots(pending, bea));
    expect(hours(pending)).toBe(4);
    await publish(S);
  });

  it("con el lunes sin hacer, al regenerar el miércoles lo pendiente se coloca con los dos", async () => {
    const [a, b] = await assemblyOnly(["Hotel A", "Hotel B"]);
    await choose(a!, [ana, bea]);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    const initial = await rowsOf();
    expect(before(initial, TUESDAY)).toHaveLength(4);

    setClock(WEDNESDAY, 6);
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    const rows = await rowsOf();
    expect(before(rows, WEDNESDAY)).toEqual(initial);
    for (const task of [ens(a!), ens(b!)]) {
      const pending = from(ofTask(rows, task.id), WEDNESDAY);
      expect(hours(pending)).toBe(4);
      expect(slots(pending, ana)).toEqual(slots(pending, bea));
    }
    expectNoOverlaps(rows);
    await publish(S);
  });

  it("a medias: lo pasado queda y lo que falta se coloca con los dos, sin horas de más ni de menos", async () => {
    const [lamp] = await assemblyOnly(["Hotel A"], 20); // 20 h: lunes 8, martes 8, miércoles 4
    await choose(lamp!, [ana, bea]);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    const initial = await rowsOf();
    expect(from(initial, WEDNESDAY)).toHaveLength(2);

    setClock(WEDNESDAY, 6);
    for (const pass of [1, 2]) {
      const job = await generate(S, { planFromDate: iso(WEDNESDAY) });
      expect(job.warnings.filter((w) => w.startsWith("OT"))).toEqual([]);
      const rows = await rowsOf();
      expect(before(rows, WEDNESDAY)).toEqual(before(initial, WEDNESDAY));
      const pending = from(rows, WEDNESDAY);
      expect(slots(pending, ana), `pasada ${pass}`).toEqual(slots(pending, bea));
      expect(hours(pending), `pasada ${pass}`).toBe(40);
      expectNoOverlaps(rows);
    }
    await publish(S);
  });

  it("publicada y con el responsable ausente de miércoles a viernes: al regenerar nadie queda en días de ausencia", async () => {
    const [lamp] = await assemblyOnly(["Hotel A"], 20);
    await choose(lamp!, [ana, bea]);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    await publish(S);
    setClock(TUESDAY, 6);
    await absent(ana, WEDNESDAY, FRIDAY);
    await generate(S, { planFromDate: iso(TUESDAY) });
    const tuesday = from(await rowsOf(), TUESDAY);
    expect(people(tuesday)).toEqual([ana, bea].sort());
    expect(from(tuesday, WEDNESDAY)).toEqual([]);

    setClock(WEDNESDAY, 6);
    const job = await generate(S, { planFromDate: iso(WEDNESDAY) });
    expect(from(await rowsOf(), WEDNESDAY)).toEqual([]);
    expect(job.warnings.join(" / ")).toMatch(/OT.*ANA \(elegido a mano\) no está disponible/);
  });
});

describe("cambio de persona a mitad de semana", () => {
  it("lo hecho y lo pasado es de una; lo pendiente, de la otra; se regenera y se publica", async () => {
    const [lamp] = await assemblyOnly(["Hotel A"], 20);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    setClock(TUESDAY, 18);
    await logHours(world.users.ana.email, lamp!, "ENSAMBLAJE", MONDAY, 8, 4);

    setClock(WEDNESDAY, 6);
    expect(await choose(lamp!, [bea])).toEqual({ pending: false });
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    const rows = await rowsOf();
    expect(people(before(rows, WEDNESDAY))).toEqual([ana]);
    expect(people(from(rows, WEDNESDAY))).toEqual([bea]);
    expect(hours(from(rows, WEDNESDAY))).toBe(16);
    expectNoOverlaps(rows);
    await publish(S);
  });

  it("desde el viernes: lo de hoy a jueves sigue con quien estaba y no se pierde", async () => {
    const [lamp] = await assemblyOnly(["Hotel A"], 20);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    setClock(WEDNESDAY, 6);
    await absent(bea, WEDNESDAY, day(S, 3));
    expect((await choose(lamp!, [bea])).pending).toBe(true);
    await generate(S, { planFromDate: iso(FRIDAY) });
    const rows = await rowsOf();
    expect(people(before(rows, FRIDAY))).toEqual([ana]);
    expect(hours(before(rows, FRIDAY))).toBe(20);
    expect(people(from(rows, FRIDAY))).toEqual([bea]);
    expect(hours(from(rows, FRIDAY))).toBe(8);
    await publish(S);
  });
});

describe("cambiar a un operario ocupado", () => {
  it("queda pendiente y se aplica al regenerar, sin dejar franjas del anterior ni perder horas", async () => {
    const [lamp] = await assemblyOnly(["Hotel A"], 20);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    await choose(lamp!, [ana]);
    setClock(WEDNESDAY, 6);
    await absent(bea, WEDNESDAY, WEDNESDAY);
    expect((await choose(lamp!, [bea])).pending).toBe(true);

    const job = await generate(S, { planFromDate: iso(WEDNESDAY) });
    const pending = from(await rowsOf(), WEDNESDAY);
    expect(people(pending)).toEqual([bea]);
    expect(from(pending, day(S, 3))).toEqual(pending); // el miércoles está ausente
    expect(hours(pending) + job.totalUnscheduledHours).toBe(20);
    expect(people(before(await rowsOf(), WEDNESDAY))).toEqual([ana]);
    await publish(S);
  });

  it("lo que ya está en otra semana no se toca al regenerar esta ni impide aplicar el apoyo", async () => {
    const [a, b] = await assemblyOnly(["Hotel A", "Hotel B"], 4);
    setClock(MONDAY, 6);
    useGreedySolver((r) => ({ ...r, assignments: r.assignments.filter((x) => x.taskId === ens(b!).id) }));
    await generate(NEXT);
    useGreedySolver();
    const next = await rowsOf();
    expect(people(next)).toEqual([ana]);
    await absent(bea, NEXT, day(NEXT, 4));
    expect((await choose(a!, [ana, bea])).pending).toBe(true);

    await generate(S, { planFromDate: iso(MONDAY) });
    const rows = await rowsOf();
    expect(inWeek(rows, NEXT).map((r) => r.id)).toEqual(next.map((r) => r.id));
    const current = inWeek(rows, S);
    expect(ofTask(current, ens(a!).id)).toEqual(current);
    expect(slots(current, ana)).toEqual(slots(current, bea));
    expect(hours(current)).toBe(8);
  });
});

describe("chapas con operarios elegidos", () => {
  it("el planning acaba con los dos elegidos, no con tres", async () => {
    await prisma.elementTypeProcess.updateMany({ where: { process: "ENSAMBLAJE" }, data: { requiredWorkers: 2 } });
    const dani = await prisma.person.create({
      data: {
        iniciales: "AAD",
        alias: "AAD",
        color: "#000000",
        personNaves: { create: { naveId: world.naves.n1.id } },
        specialties: { create: { process: "ENSAMBLAJE", isPrimary: true } },
      },
    });
    const [lamp] = await assemblyOnly(["Hotel A"], 4);
    await choose(lamp!, [ana, bea]);
    setClock(MONDAY, 6);
    for (let pass = 0; pass < 2; pass += 1) {
      await generate(S, { planFromDate: iso(MONDAY) });
      const rows = await rowsOf();
      expect(people(rows)).toEqual([ana, bea].sort());
      expect(people(rows)).not.toContain(dani.id);
      expect(hours(rows)).toBe(8);
    }
    await publish(S);
  });
});

describe("chapas con un responsable elegido que el solver no pone", () => {
  it("el aviso no dice que no tenga hueco", async () => {
    await prisma.elementTypeProcess.updateMany({ where: { process: "ENSAMBLAJE" }, data: { requiredWorkers: 2 } });
    await prisma.person.create({
      data: {
        iniciales: "AAD",
        alias: "AAD",
        color: "#000000",
        personNaves: { create: { naveId: world.naves.n1.id } },
        specialties: { create: { process: "ENSAMBLAJE", isPrimary: true } },
      },
    });
    const [lamp] = await assemblyOnly(["Hotel A"], 4);
    await choose(lamp!, [bea, ana]); // el solver falso coge a AAD y ANA
    setClock(MONDAY, 6);
    const { number } = await prisma.workOrder.findUniqueOrThrow({ where: { id: ens(lamp!).workOrderId! } });
    expect((await generate(S, { planFromDate: iso(MONDAY) })).warnings).toEqual([
      `${number}: el planificador reparte las tareas de varios operarios a la vez sin mirar los elegidos (BEA, ANA); ha puesto a AAD, ANA.`,
    ]);
  });
});

describe("si el planning cambia mientras se calcula, no se guarda nada", () => {
  const CHANGED = /El planning ha cambiado mientras se calculaba\. Vuelve a generarlo\./;

  it.each([
    [
      "alguien elige operarios",
      async (lamp: Lamps[number]) => {
        await choose(lamp, [bea]);
      },
    ],
    [
      "alguien publica el borrador",
      async () => {
        await publish(S);
      },
    ],
    [
      "entra una imprevista en el borrador",
      async (lamp: Lamps[number]) => {
        await loginAs(world.users.jefe.email);
        unwrap(
          await createAdHocTask({
            projectId: lamp.projectId,
            personIds: [ana],
            estimatedHours: 2,
            notes: "Rehacer embalaje",
            internalNotes: "Golpe en transporte",
          }),
        );
      },
    ],
  ])("si %s", async (_name, change) => {
    await adHocPool();
    const [lamp] = await assemblyOnly(["Hotel A"], 4);
    setClock(MONDAY, 6);
    await generate(S, { planFromDate: iso(MONDAY) });
    const state = async () => ({
      plannings: await prisma.planning.findMany({ orderBy: { id: "asc" } }),
      rows: await rowsOf(),
    });

    let changed: Awaited<ReturnType<typeof state>> | undefined;
    useGreedySolver(async (response) => {
      await change(lamp!);
      changed = await state();
      return response;
    });
    const job = await runJob(S, { planFromDate: iso(MONDAY) });
    expect(job.status).toBe(PlanningJobStatus.FAILED);
    expect(job.error).toMatch(CHANGED);
    expect(await state()).toEqual(changed);

    useGreedySolver();
    await generate(S, { planFromDate: iso(MONDAY) });
    expect(hours(await rowsOf(ens(lamp!).id))).toBe(4);
    expectNoOverlaps(await rowsOf());
  });

  it("también si se publica un borrador posterior que se iba a borrar", async () => {
    const [lamp] = await assemblyOnly(["Hotel A"], 4);
    setClock(MONDAY, 6);
    await generate(NEXT);
    const next = await rowsOf();
    useGreedySolver(async (response) => {
      await publish(NEXT);
      return response;
    });
    const job = await runJob(S, { mode: { kind: "MONTH" }, planFromDate: iso(MONDAY) });
    expect(job.error).toMatch(CHANGED);
    expect(await rowsOf()).toEqual(next);
    expect(hours(await rowsOf(ens(lamp!).id))).toBe(4);
  });
});

describe("imprevistas", () => {
  it("la del lunes sin hacer se replanifica al regenerar el miércoles, sin tocar la del lunes ni repetirla", async () => {
    await adHocPool();
    const [lamp] = await assemblyOnly(["Hotel A"]);
    setClock(MONDAY, 6);
    await loginAs(world.users.jefe.email);
    const { taskId } = unwrap(
      await createAdHocTask({
        projectId: lamp!.projectId,
        personIds: [ana, bea],
        estimatedHours: 2,
        notes: "Rehacer embalaje",
        internalNotes: "Golpe en transporte",
      }),
    );
    await generate(S, { planFromDate: iso(MONDAY) });
    const initial = await rowsOf(taskId);
    expect(before(initial, TUESDAY)).toHaveLength(2);

    setClock(WEDNESDAY, 6);
    for (const pass of [1, 2]) {
      await generate(S, { planFromDate: iso(WEDNESDAY) });
      const rows = await rowsOf(taskId);
      expect(before(rows, WEDNESDAY), `pasada ${pass}`).toEqual(initial);
      expect(hours(from(rows, WEDNESDAY)), `pasada ${pass}`).toBe(4);
      expectNoOverlaps(await rowsOf());
    }
  });
});

describe("el apoyo de una OT no se pierde por un choque evitable", () => {
  /** El solver coloca a Ana (OT de dos, con Bea) y a Bea (su propia OT) a la misma hora. */
  async function collidingWorkOrders() {
    const [pair] = await assemblyOnly(["Hotel A"], 4);
    const [own] = await assemblyOnly(["Hotel B"], 4);
    await choose(pair!, [ana, bea]);
    await choose(own!, [bea]);
    const { number } = await prisma.workOrder.findUniqueOrThrow({ where: { id: ens(pair!).workOrderId! } });
    setClock(MONDAY, 6);
    return { pair: ens(pair!).id, own: ens(own!).id, number };
  }

  it("se vuelve a calcular reservando a los dos: la pareja y la otra OT quedan planificadas", async () => {
    const { pair, own } = await collidingWorkOrders();
    const requests = useGreedySolver();
    for (const pass of [1, 2]) {
      requests.length = 0;
      const job = await generate(S, { planFromDate: iso(MONDAY) });
      expect(requests, `pasada ${pass}`).toHaveLength(2);
      expect(job.warnings).toEqual([]);
      const rows = await rowsOf();
      expect(hours(ofTask(rows, pair))).toBe(8);
      expect(slots(ofTask(rows, pair), ana)).toEqual(slots(ofTask(rows, pair), bea));
      expect(people(ofTask(rows, own))).toEqual([bea]);
      expect(hours(ofTask(rows, own))).toBe(4);
      expect(rows.every((r) => r.process === "ENSAMBLAJE")).toBe(true);
      expectNoOverlaps(rows);
    }
    await publish(S);
  });

  it.each([
    ["falla", () => new Response("caído", { status: 500 })],
    ["deja más horas sin colocar", (r: SolverResponse) => ({ ...r, assignments: [], unscheduledHours: 8 })],
  ])("si el segundo cálculo %s, se queda el primero y el aviso dice quién falta y por qué", async (_name, second) => {
    const { pair, own, number } = await collidingWorkOrders();
    useGreedySolver((r, call) => (call === 1 ? r : second(r)));
    const job = await generate(S, { planFromDate: iso(MONDAY) });
    const rows = await rowsOf();
    expect(people(ofTask(rows, pair))).toEqual([ana]);
    expect(people(ofTask(rows, own))).toEqual([bea]);
    const date = iso(MONDAY).split("-").reverse().join("/");
    expect(job.warnings).toEqual([
      `${number}: Solo se ha planificado a ANA; falta BEA: ya tiene otra tarea a esa hora el ${date}.`,
    ]);
  });

  it("sin choque no se calcula dos veces", async () => {
    const [pair] = await assemblyOnly(["Hotel A"], 4);
    await choose(pair!, [ana, bea]);
    setClock(MONDAY, 6);
    const requests = useGreedySolver();
    await generate(S, { planFromDate: iso(MONDAY) });
    expect(requests).toHaveLength(1);
    expect(people(await rowsOf())).toEqual([ana, bea].sort());
  });

  it("una imprevista del apoyo no le quita el hueco de la OT", async () => {
    await adHocPool();
    const [pair] = await assemblyOnly(["Hotel A"], 4);
    await choose(pair!, [ana, bea]);
    setClock(MONDAY, 6);
    await loginAs(world.users.jefe.email);
    const { taskId } = unwrap(
      await createAdHocTask({
        projectId: pair!.projectId,
        personIds: [bea],
        estimatedHours: 2,
        notes: "Rehacer embalaje",
        internalNotes: "Golpe en transporte",
      }),
    );
    const job = await generate(S, { planFromDate: iso(MONDAY) });
    expect(job.warnings).toEqual([]);
    const rows = await rowsOf();
    expect(people(ofTask(rows, ens(pair!).id))).toEqual([ana, bea].sort());
    expect(hours(ofTask(rows, taskId))).toBe(2);
    expectNoOverlaps(rows);
  });

  it("el solver real acepta la reserva de los dos", async () => {
    const { pair, own } = await collidingWorkOrders();
    const requests = useGreedySolver((r, call) =>
      call === 1
        ? r
        : realFetch(`${process.env.PLANNING_SOLVER_URL}/solve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(requests.at(-1)),
          }),
    );
    const job = await generate(S, { planFromDate: iso(MONDAY) });
    expect(job.warnings).toEqual([]);
    const rows = await rowsOf();
    expect(hours(ofTask(rows, pair))).toBe(8);
    expect(slots(ofTask(rows, pair), ana)).toEqual(slots(ofTask(rows, pair), bea));
    expect(hours(ofTask(rows, own))).toBe(4);
    expectNoOverlaps(rows);
  });
});

describe("con el solver real", () => {
  it("hoy con 3 h fichadas y dos franjas manuales de hoy: hay solución y no solapa", async () => {
    const [a, b] = await assemblyOnly(["Hotel A", "Hotel B"]);
    setClock(WEDNESDAY, 6);
    await generate(S, { planFromDate: iso(WEDNESDAY) }); // miércoles 0-2 y 2-4, Ana
    await prisma.planningAssignment.updateMany({ data: { isOverride: true } });
    const initial = await rowsOf();
    expect(slots(initial, ana)).toEqual([`${iso(WEDNESDAY)} 0-2`, `${iso(WEDNESDAY)} 2-4`]);
    setClock(WEDNESDAY, 11);
    await logHours(world.users.ana.email, a!, "ENSAMBLAJE", WEDNESDAY, 7, 2);
    await logHours(world.users.ana.email, b!, "ENSAMBLAJE", WEDNESDAY, 9, 1);
    const other = await createPlannableLamp(world, { name: "Hotel C" });

    vi.restoreAllMocks(); // solver real
    await generate(S, { planFromDate: iso(WEDNESDAY) });
    const rows = await rowsOf();
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const r of initial) expect(byId.get(r.id)).toEqual(r);
    for (const t of other.tasks) expect(hours(ofTask(rows, t.id)), t.process).toBeGreaterThanOrEqual(t.estimatedHours);
    expectNoOverlaps(rows);
    await publish(S);
  });
});
