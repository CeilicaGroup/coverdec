import { beforeEach, describe, expect, it } from "vitest";
import { PlanningStatus, WorkOrderStatus } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { getMondayOf, isoWeek } from "@/lib/week";
import { isTaskUnlocked } from "@/features/projects/lamp-tasks";
import { completeTask, recordAndCompleteGroupedOtTasks, startTimer } from "@/features/time-tracking/actions";
import { loadWorkerQueue } from "@/features/time-tracking/worker-queue";
import { todayPlanningDate } from "@/features/work-orders/plan-executor-changes";
import { buildWorld, createPlannableLamp, expectFail, loginAs, unwrap, type World } from "@/test/integration/world";

// Las actions usan la fecha real: todo se planifica respecto a hoy.
const DAY_MS = 86_400_000;
const today = () => todayPlanningDate(new Date());
const weeksFromNow = (n: number) => new Date(getMondayOf(today()).getTime() + n * 7 * DAY_MS);

type PersonKey = "ana" | "bea" | "carl";

let world: World;

beforeEach(async () => {
  world = await buildWorld();
  // Carl también trabaja en la nave 1.
  await prisma.personNave.create({ data: { personId: world.people.carl.id, naveId: world.naves.n1.id } });
});

async function plan(date: Date, rows: { taskId: string; person: PersonKey }[]) {
  const weekStart = getMondayOf(date);
  const iso = isoWeek(weekStart);
  const key = { naveId: world.naves.n1.id, year: iso.year, week: iso.week };
  const planning = await prisma.planning.upsert({
    where: { naveId_year_week: key },
    update: {},
    create: {
      ...key,
      weekStart,
      weekEnd: new Date(weekStart.getTime() + 6 * DAY_MS),
      status: PlanningStatus.PUBLISHED,
      publishedAt: weekStart,
    },
  });
  await prisma.planningAssignment.createMany({
    data: rows.map((r, i) => ({
      planningId: planning.id,
      taskId: r.taskId,
      personId: world.people[r.person].id,
      date,
      startSlot: i,
      endSlot: i + 1,
      hours: 1,
      process: "CNC",
    })),
  });
}

/** OT de CNC con `units` tareas, por orden dentro de la OT. */
async function cncOt(units: number) {
  const lamp = await createPlannableLamp(world, { name: "Hotel OT", units });
  const otId = lamp.workOrderIdByProcess.CNC!;
  const tasks = await prisma.task.findMany({ where: { workOrderId: otId }, orderBy: { workOrderSequence: "asc" } });
  expect(tasks).toHaveLength(units);
  return { ...lamp, otId, ids: tasks.map((t) => t.id) };
}
type Ot = Awaited<ReturnType<typeof cncOt>>;

async function completedIn(ot: Ot) {
  const rows = await prisma.task.findMany({ where: { workOrderId: ot.otId, isCompleted: true }, select: { id: true } });
  return rows.map((r) => ot.ids.indexOf(r.id) + 1).sort((a, b) => a - b);
}

async function otStatus(ot: Ot) {
  return (await prisma.workOrder.findUniqueOrThrow({ where: { id: ot.otId } })).status;
}

function manual(ot: Ot, taskId: string, quantity: number) {
  return recordAndCompleteGroupedOtTasks({
    mode: "manualRanges",
    taskId,
    projectId: ot.projectId,
    lampId: ot.lampId,
    process: "CNC",
    quantity,
    ranges: [{ startedAt: "2026-10-20T08:00:00.000Z", endedAt: "2026-10-20T09:10:00.000Z" }],
  });
}

/** Timer en marcha desde hace una hora en esa tarea. */
async function runningTimer(ot: Ot, taskId: string, userId: string) {
  unwrap(await startTimer({ projectId: ot.projectId, lampId: ot.lampId, taskId, process: "CNC" }));
  const open = await prisma.timeEntry.findFirstOrThrow({ where: { userId, endedAt: null } });
  await prisma.timeEntry.update({ where: { id: open.id }, data: { startedAt: new Date(Date.now() - 3_600_000) } });
  return open.id;
}

describe("completar empieza por la tarea elegida y sigue por la cola de quien ficha", () => {
  /** OT de 5: la 1 y la 2 planificadas hoy y la 3, 4 y 5 retrasadas, todo de Ana. La cola de Ana: 3, 4, 5, 1, 2. */
  async function otConRetrasadas() {
    const ot = await cncOt(5);
    await plan(today(), [0, 1].map((i) => ({ taskId: ot.ids[i]!, person: "ana" as const })));
    await plan(weeksFromNow(-1), [2, 3, 4].map((i) => ({ taskId: ot.ids[i]!, person: "ana" as const })));
    await loginAs(world.users.ana.email);
    return ot;
  }

  it("«Completar 1» con timer cierra la elegida, no la primera de la OT", async () => {
    const ot = await otConRetrasadas();
    const timerEntryId = await runningTimer(ot, ot.ids[2]!, world.users.ana.id);
    unwrap(await recordAndCompleteGroupedOtTasks({ mode: "timer", taskId: ot.ids[2]!, timerEntryId, quantity: 1 }));
    expect(await completedIn(ot)).toEqual([3]);
    const entry = await prisma.timeEntry.findUniqueOrThrow({ where: { id: timerEntryId } });
    expect(entry.taskId).toBe(ot.ids[2]);
    expect(entry.hours).toBeCloseTo(1, 0);
  });

  it("«Completar varias» con 3 cierra 3, 4 y 5", async () => {
    const ot = await otConRetrasadas();
    const timerEntryId = await runningTimer(ot, ot.ids[2]!, world.users.ana.id);
    unwrap(await recordAndCompleteGroupedOtTasks({ mode: "timer", taskId: ot.ids[2]!, timerEntryId, quantity: 3 }));
    expect(await completedIn(ot)).toEqual([3, 4, 5]);
  });

  it("registro manual con 2 cierra 3 y 4; desde la última de la cola sigue por el principio", async () => {
    const ot = await otConRetrasadas();
    unwrap(await manual(ot, ot.ids[2]!, 2));
    expect(await completedIn(ot)).toEqual([3, 4]);
    await prisma.timeEntry.deleteMany({});
    // Cola: 5, 1, 2. Desde la 2 (la última): 2 y 5.
    unwrap(await manual(ot, ot.ids[1]!, 2));
    expect(await completedIn(ot)).toEqual([2, 3, 4, 5]);
  });

  it("no toca las de la OT que tiene otra persona, ni deja pasarse de las propias", async () => {
    const ot = await cncOt(4);
    await plan(today(), [
      { taskId: ot.ids[0]!, person: "bea" },
      { taskId: ot.ids[1]!, person: "bea" },
      { taskId: ot.ids[2]!, person: "ana" },
      { taskId: ot.ids[3]!, person: "ana" },
    ]);
    await loginAs(world.users.ana.email);
    expect(expectFail(await manual(ot, ot.ids[2]!, 3))).toMatch(/Solo quedan 2/);
    unwrap(await manual(ot, ot.ids[2]!, 2));
    expect(await completedIn(ot)).toEqual([3, 4]);
  });

  it("sin la OT en su cola: la elegida y las siguientes de la OT", async () => {
    const ot = await cncOt(4);
    await loginAs(world.users.ana.email);
    unwrap(await manual(ot, ot.ids[1]!, 2));
    expect(await completedIn(ot)).toEqual([2, 3]);
  });

  it("respeta el bloqueo: la elegida bloqueada se rechaza y las bloqueadas se saltan", async () => {
    const lamp = await createPlannableLamp(world, { name: "Hotel Bloqueo", units: 3 });
    const otId = lamp.workOrderIdByProcess.ENSAMBLAJE!;
    const ens = await prisma.task.findMany({ where: { workOrderId: otId }, orderBy: { workOrderSequence: "asc" } });
    const ot: Ot = { ...lamp, otId, ids: ens.map((t) => t.id) };
    // Solo se ha terminado el CNC de la 1 y la 3.
    const done = [ens[0]!, ens[2]!].map((t) => t.lampElementId);
    expect(new Set(ens.map((t) => t.lampElementId)).size).toBe(3);
    await prisma.task.updateMany({
      where: { lampId: lamp.lampId, process: "CNC", lampElementId: { in: done as string[] } },
      data: { isCompleted: true },
    });
    await plan(today(), ens.map((t) => ({ taskId: t.id, person: "ana" as const })));
    const register = (taskId: string, quantity: number) =>
      recordAndCompleteGroupedOtTasks({
        mode: "manualRanges",
        taskId,
        projectId: lamp.projectId,
        lampId: lamp.lampId,
        process: "ENSAMBLAJE",
        quantity,
        ranges: [{ startedAt: "2026-10-20T08:00:00.000Z", endedAt: "2026-10-20T09:10:00.000Z" }],
      });
    expect(await Promise.all(ens.map((t) => isTaskUnlocked(t.id)))).toEqual([true, false, true]);

    await loginAs(world.users.ana.email);
    expect(expectFail(await register(ens[1]!.id, 1))).toMatch(/bloqueada/);
    expect(expectFail(await register(ens[0]!.id, 3))).toMatch(/bloqueada/);
    expect(await completedIn(ot)).toEqual([]);
    expect(await prisma.timeEntry.count()).toBe(0);
    unwrap(await register(ens[0]!.id, 2));
    expect(await completedIn(ot)).toEqual([1, 3]);
  });
});

describe("«Completar 1» con el timer en marcha", () => {
  it.each([["OT de una sola tarea", true], ["tarea sin OT", false]])(
    "%s: para el timer, guarda las horas y completa",
    async (_name, withOt) => {
      const ot = await cncOt(1);
      const taskId = ot.ids[0]!;
      if (!withOt) await prisma.task.update({ where: { id: taskId }, data: { workOrderId: null } });
      await plan(today(), [{ taskId, person: "ana" }]);
      await loginAs(world.users.ana.email);
      const timerEntryId = await runningTimer(ot, taskId, world.users.ana.id);
      unwrap(await recordAndCompleteGroupedOtTasks({ mode: "timer", taskId, timerEntryId, quantity: 1 }));

      expect((await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).isCompleted).toBe(true);
      const entries = await prisma.timeEntry.findMany();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.endedAt).not.toBeNull();
      expect(entries[0]!.hours).toBeCloseTo(1, 0);
      if (withOt) expect(await otStatus(ot)).toBe(WorkOrderStatus.CLOSED);
    },
  );
});

describe("firman todos: quién tiene que firmar tras replanificar", () => {
  let ot: Ot;
  let taskId: string;

  beforeEach(async () => {
    ot = await cncOt(1);
    taskId = ot.ids[0]!;
    await prisma.task.update({ where: { id: taskId }, data: { signoffAll: true } });
    await plan(weeksFromNow(-2), [
      { taskId, person: "ana" },
      { taskId, person: "bea" },
    ]);
  });

  async function sign(person: PersonKey) {
    await loginAs(world.users[person].email);
    const { signedOnly } = unwrap(await completeTask({ taskId }));
    const { isCompleted } = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    return { signedOnly, isCompleted };
  }
  const replan = () =>
    plan(today(), [
      { taskId, person: "bea" },
      { taskId, person: "carl" },
    ]);

  it("sin replanificar firman los de la última semana publicada", async () => {
    expect(await sign("bea")).toEqual({ signedOnly: 1, isCompleted: false });
    expect(await sign("ana")).toEqual({ signedOnly: 0, isCompleted: true });
  });

  it("de Ana y Bea a Bea y Carl: cierran Bea y Carl, sin esperar a Ana", async () => {
    await replan();
    expect(await sign("bea")).toEqual({ signedOnly: 1, isCompleted: false });
    expect(await sign("carl")).toEqual({ signedOnly: 0, isCompleted: true });
  });

  it("la firma de antes vale: Bea ya firmó, basta la de Carl", async () => {
    await sign("bea");
    await replan();
    expect(await sign("carl")).toEqual({ signedOnly: 0, isCompleted: true });
  });

  it("quien ya no está planificado firma, pero no la cierra saltándose a los demás", async () => {
    await replan();
    expect(await sign("ana")).toEqual({ signedOnly: 1, isCompleted: false });
    await sign("bea");
    expect(await sign("carl")).toEqual({ signedOnly: 0, isCompleted: true });
  });

  it("si los que siguen planificados ya firmaron, la firma de quien ya no lo está la cierra", async () => {
    await sign("bea");
    await plan(today(), [{ taskId, person: "bea" }]);
    expect(await sign("ana")).toEqual({ signedOnly: 0, isCompleted: true });
  });

  it("quien trabajó en ella y perdió su fila al replanificar hoy, firma sin cerrarla", async () => {
    await loginAs(world.users.ana.email);
    const timerId = await runningTimer(ot, taskId, world.users.ana.id);
    await prisma.timeEntry.update({ where: { id: timerId }, data: { endedAt: new Date(), hours: 1 } });
    await prisma.planningAssignment.deleteMany({ where: { personId: world.people.ana.id } });
    await replan();
    expect(await sign("ana")).toEqual({ signedOnly: 1, isCompleted: false });
  });

  it("los operarios elegidos a mano siguen exigidos aunque no estén en el planning", async () => {
    await prisma.workOrderExecutor.create({
      data: { workOrderId: ot.otId, personId: world.people.ana.id, position: 0 },
    });
    await replan();
    await sign("bea");
    expect(await sign("carl")).toEqual({ signedOnly: 1, isCompleted: false });
    expect(await sign("ana")).toEqual({ signedOnly: 0, isCompleted: true });
  });

  it("el sustituto la cierra como siempre, aunque ya tenga horas en ella", async () => {
    await replan();
    await prisma.taskParticipant.create({ data: { taskId, personId: world.people.ana.id } });
    await loginAs(world.users.ana.email);
    unwrap(await recordAndCompleteGroupedOtTasks({
      mode: "timer",
      taskId,
      timerEntryId: await runningTimer(ot, taskId, world.users.ana.id),
      quantity: 1,
    }));
    expect((await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).isCompleted).toBe(true);
  });
});

describe("firman todos: la cola enseña la tarea a quien tiene que firmarla o cerrarla", () => {
  let ot: Ot;
  let taskId: string;

  beforeEach(async () => {
    ot = await cncOt(1);
    taskId = ot.ids[0]!;
    await prisma.task.update({ where: { id: taskId }, data: { signoffAll: true } });
  });

  async function choose(...people: PersonKey[]) {
    await prisma.workOrderExecutor.deleteMany({ where: { workOrderId: ot.otId } });
    await prisma.workOrderExecutor.createMany({
      data: people.map((p, position) => ({ workOrderId: ot.otId, personId: world.people[p].id, position })),
    });
  }
  const planToday = (...people: PersonKey[]) => plan(today(), people.map((person) => ({ taskId, person })));

  function queueOf(person: PersonKey, naveId = world.naves.n1.id) {
    return loadWorkerQueue(prisma, {
      personId: world.people[person].id,
      today: today(),
      viewMode: "published_only",
      naveScope: [naveId],
    });
  }
  /** Quién ve la tarea en su cola. */
  async function seenBy() {
    const people: PersonKey[] = ["ana", "bea", "carl"];
    const queues = await Promise.all(people.map((p) => queueOf(p)));
    return people.filter((_, i) => queues[i]!.some((item) => item.task.id === taskId));
  }
  async function complete(person: PersonKey) {
    await loginAs(world.users[person].email);
    unwrap(await completeTask({ taskId }));
    return (await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).isCompleted;
  }

  it("elegidos Ana y Bea, planificados Bea y Carl: Ana la ve aunque no esté planificada, firma y se cierra", async () => {
    await choose("ana", "bea");
    await planToday("bea", "carl");
    expect(await seenBy()).toEqual(["ana", "bea", "carl"]);
    expect((await queueOf("ana"))[0]).toMatchObject({ slots: [], isOverdue: false, isSubstitute: false });

    expect(await complete("bea")).toBe(false);
    expect(await seenBy()).toEqual(["ana", "carl"]);
    expect(await complete("carl")).toBe(false);
    expect(await seenBy()).toEqual(["ana"]);
    expect(await complete("ana")).toBe(true);
    expect(await seenBy()).toEqual([]);
    expect(await otStatus(ot)).toBe(WorkOrderStatus.CLOSED);
  });

  /** Ana y Bea; Bea firma; la OT pasa a solo Bea y se vuelve a publicar. */
  async function soloBeaYaFirmada() {
    await choose("ana", "bea");
    await planToday("ana", "bea");
    expect(await complete("bea")).toBe(false);
    await choose("bea");
    await prisma.planningAssignment.deleteMany({});
    await planToday("bea");
  }

  it("si la única exigida ya firmó, la ve y «Completar» la cierra sin duplicar firmas ni horas", async () => {
    await soloBeaYaFirmada();
    expect(await seenBy()).toEqual(["bea"]);
    expect(await complete("bea")).toBe(true);
    expect(await seenBy()).toEqual([]);
    expect(await prisma.taskSignoff.count()).toBe(1);
    expect(await prisma.timeEntry.count()).toBe(0);
    expect(await otStatus(ot)).toBe(WorkOrderStatus.CLOSED);
  });

  it("lo mismo con el timer en marcha y con el registro manual", async () => {
    await soloBeaYaFirmada();
    await loginAs(world.users.bea.email);
    const timerEntryId = await runningTimer(ot, taskId, world.users.bea.id);
    unwrap(await recordAndCompleteGroupedOtTasks({ mode: "timer", taskId, timerEntryId, quantity: 1 }));
    expect(await completedIn(ot)).toEqual([1]);
    expect(await prisma.timeEntry.count()).toBe(1);
    expect(await prisma.taskSignoff.count()).toBe(1);

    await prisma.task.update({ where: { id: taskId }, data: { isCompleted: false } });
    await prisma.timeEntry.deleteMany({});
    unwrap(await manual(ot, taskId, 1));
    expect(await completedIn(ot)).toEqual([1]);
    expect(await prisma.timeEntry.count()).toBe(1);
  });

  it("si ya firmaron todas las exigidas y sigue abierta, la ve cualquiera de ellas y quien ya no está no", async () => {
    await choose("ana", "bea");
    await planToday("ana", "bea", "carl");
    await complete("ana");
    await complete("bea");
    expect(await seenBy()).toEqual(["carl"]);
    await prisma.planningAssignment.deleteMany({ where: { personId: world.people.carl.id } });
    expect(await seenBy()).toEqual(["ana", "bea"]);
    expect(await complete("ana")).toBe(true);
    expect(await prisma.taskSignoff.count()).toBe(2);
  });

  it("quien firmó no puede volver a registrar mientras falte otra firma", async () => {
    await choose("ana", "bea");
    await planToday("ana", "bea");
    await complete("bea");
    expect(expectFail(await manual(ot, taskId, 1))).toMatch(/Ya has dado por terminada/);
    expect(await prisma.timeEntry.count()).toBe(0);
  });

  it("solo con planning visible, de su nave y proyecto activo", async () => {
    await choose("ana", "bea");
    expect(await seenBy()).toEqual([]); // sin planificar
    await planToday("bea");
    await prisma.planning.updateMany({ data: { status: PlanningStatus.DRAFT } });
    expect(await seenBy()).toEqual([]);
    await prisma.planning.updateMany({ data: { status: PlanningStatus.PUBLISHED } });
    expect(await seenBy()).toEqual(["ana", "bea"]);
    expect(await queueOf("ana", world.naves.n2.id)).toEqual([]);
    await prisma.project.updateMany({ data: { isActive: false } });
    expect(await seenBy()).toEqual([]);
  });

  it("la elegida sin franja no se cuela delante de sus retrasadas, y hereda el retraso de la tarea", async () => {
    const other = await cncOt(1);
    await choose("ana", "bea");
    await plan(weeksFromNow(-1), [{ taskId: other.ids[0]!, person: "ana" }]);
    await planToday("bea");
    expect((await queueOf("ana")).map((i) => [i.task.id, i.isOverdue])).toEqual([
      [other.ids[0], true],
      [taskId, false],
    ]);
    await prisma.planningAssignment.deleteMany({ where: { taskId } });
    await plan(weeksFromNow(-2), [{ taskId, person: "bea" }]);
    expect((await queueOf("ana")).map((i) => [i.task.id, i.isOverdue])).toEqual([
      [taskId, true],
      [other.ids[0], true],
    ]);
  });

  it("una persona dada de baja no se exige aunque siga elegida", async () => {
    await choose("ana", "bea");
    await planToday("bea");
    await prisma.person.update({ where: { id: world.people.ana.id }, data: { isActive: false } });
    expect(await complete("bea")).toBe(true);
  });

  it("sin «Firman todos» nada cambia: la elegida sin planificar no la ve y una la cierra", async () => {
    await prisma.task.update({ where: { id: taskId }, data: { signoffAll: false } });
    await choose("ana", "bea");
    await planToday("bea", "carl");
    expect(await seenBy()).toEqual(["bea", "carl"]);
    expect(await complete("carl")).toBe(true);
    expect(await seenBy()).toEqual([]);
  });
});

describe("dos personas a la vez en la misma OT", () => {
  async function waitingOnLocks() {
    const [row] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    return row!.n;
  }

  async function waitForBlocked(n: number) {
    const deadline = Date.now() + 60_000;
    while ((await waitingOnLocks()) < n) {
      if (Date.now() > deadline) throw new Error(`no hay ${n} transacciones esperando`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Lanza las dos acciones con las tareas bloqueadas desde fuera, para que coincidan seguro. */
  async function atOnce<T>(taskIds: string[], first: [PersonKey, () => Promise<T>], second: [PersonKey, () => Promise<T>]) {
    const started: Promise<T>[] = [];
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ANY(${taskIds}) FOR UPDATE`;
        for (const [i, [person, action]] of [first, second].entries()) {
          await loginAs(world.users[person].email);
          started.push(action());
          await waitForBlocked(i + 1);
        }
      },
      { timeout: 120_000, maxWait: 60_000 },
    );
    return Promise.all(started);
  }

  it("firman todos: con las dos firmas a la vez se cierra", async () => {
    const ot = await cncOt(1);
    const taskId = ot.ids[0]!;
    await prisma.task.update({ where: { id: taskId }, data: { signoffAll: true } });
    await plan(today(), [
      { taskId, person: "ana" },
      { taskId, person: "bea" },
    ]);
    const results = await atOnce(
      [taskId],
      ["ana", () => completeTask({ taskId })],
      ["bea", () => completeTask({ taskId })],
    );
    expect(results.map((r) => unwrap(r).signedOnly).sort()).toEqual([0, 1]);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).isCompleted).toBe(true);
    expect(await otStatus(ot)).toBe(WorkOrderStatus.CLOSED);
  });

  it("firman todos sin OT: también se cierra", async () => {
    const ot = await cncOt(1);
    const taskId = ot.ids[0]!;
    await prisma.task.update({ where: { id: taskId }, data: { signoffAll: true, workOrderId: null } });
    await plan(today(), [
      { taskId, person: "ana" },
      { taskId, person: "bea" },
    ]);
    const results = await atOnce(
      [taskId],
      ["ana", () => completeTask({ taskId })],
      ["bea", () => completeTask({ taskId })],
    );
    results.forEach((r) => unwrap(r));
    expect((await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).isCompleted).toBe(true);
  });

  it("las mismas piezas no se completan dos veces: el segundo recibe el aviso y no deja horas", async () => {
    const ot = await cncOt(4);
    const results = await atOnce(
      ot.ids,
      ["ana", () => manual(ot, ot.ids[0]!, 2)],
      ["bea", () => manual(ot, ot.ids[0]!, 2)],
    );
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(expectFail(results.find((r) => !r.ok)!)).toMatch(/ya está completada/);
    expect(await completedIn(ot)).toEqual([1, 2]);
    expect(await prisma.timeEntry.count()).toBe(2);
  });

  it("las últimas piezas completadas a la vez cierran la OT", async () => {
    const ot = await cncOt(4);
    const results = await atOnce(
      ot.ids,
      ["ana", () => manual(ot, ot.ids[0]!, 2)],
      ["bea", () => manual(ot, ot.ids[2]!, 2)],
    );
    results.forEach((r) => unwrap(r));
    expect(await completedIn(ot)).toEqual([1, 2, 3, 4]);
    expect(await otStatus(ot)).toBe(WorkOrderStatus.CLOSED);
  });
});
