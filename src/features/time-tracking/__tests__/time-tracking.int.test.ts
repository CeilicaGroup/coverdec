import { beforeEach, describe, expect, it } from "vitest";
import { WorkOrderStatus } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import {
  completeTask,
  createManualEntriesFromRanges,
  createManualEntry,
  deleteEntry,
  recordAndCompleteGroupedOtTasks,
  startTimer,
  stopTimer,
  uncompleteTask,
  updateEntry,
} from "@/features/time-tracking/actions";
import { setWorkOrderExecutors } from "@/features/work-orders/set-work-order-executors";
import {
  buildWorld,
  createPlannableLamp,
  expectFail,
  loginAs,
  unwrap,
  type World,
} from "@/test/integration/world";

let world: World;
let lamp: Awaited<ReturnType<typeof createPlannableLamp>>;

// Un martes ya pasado, por la mañana (sin cruzar la comida).
const DAY = "2026-10-20";
const at = (hhmm: string) => `${DAY}T${hhmm}:00.000Z`;

beforeEach(async () => {
  world = await buildWorld();
  lamp = await createPlannableLamp(world); // 1 unidad TELA 2 m²: CNC → ENSAMBLAJE → PINTURA
});

const task = (process: string) => lamp.tasks.find((t) => t.process === process)!;

function logHours(process: string, startedAt: string, hours: number) {
  const t = task(process);
  return createManualEntry({ projectId: lamp.projectId, lampId: lamp.lampId, taskId: t.id, process, startedAt, hours });
}

async function workOrderStatus(process: string) {
  return (await prisma.workOrder.findUniqueOrThrow({ where: { id: lamp.workOrderIdByProcess[process] } })).status;
}

/** Invariante: una OT está cerrada si y solo si todas sus tareas están completadas. */
async function assertWorkOrdersConsistent() {
  const wos = await prisma.workOrder.findMany({ include: { tasks: { select: { isCompleted: true } } } });
  expect(wos.length).toBeGreaterThan(0);
  for (const wo of wos) {
    const allDone = wo.tasks.every((t) => t.isCompleted);
    expect(wo.status, `OT ${wo.number}: cerrada ⇔ todas sus tareas completadas`).toBe(
      allDone ? WorkOrderStatus.CLOSED : WorkOrderStatus.OPEN,
    );
  }
}

describe("cadena de procesos", () => {
  it("no deja fichar un proceso hasta completar el anterior del mismo elemento", async () => {
    await loginAs(world.users.ana.email);

    expect(expectFail(await logHours("ENSAMBLAJE", at("08:00"), 1))).toMatch(/bloqueada/);
    expect(await prisma.timeEntry.count()).toBe(0);

    unwrap(await logHours("CNC", at("08:00"), 2));
    unwrap(await completeTask({ taskId: task("CNC").id }));
    unwrap(await logHours("ENSAMBLAJE", at("10:00"), 1));

    const entries = await prisma.timeEntry.findMany({ orderBy: { startedAt: "asc" } });
    expect(entries.map((e) => [e.process, e.hours, e.userId])).toEqual([
      ["CNC", 2, world.users.ana.id],
      ["ENSAMBLAJE", 1, world.users.ana.id],
    ]);
    expect(entries[0]!.endedAt!.toISOString()).toBe(at("10:00"));
  });

  it("el timer también respeta la cadena y solo admite uno abierto por usuario", async () => {
    await loginAs(world.users.ana.email);
    const base = { projectId: lamp.projectId, lampId: lamp.lampId };

    expect(expectFail(await startTimer({ ...base, taskId: task("PINTURA").id }))).toMatch(/bloqueada/);

    unwrap(await startTimer({ ...base, taskId: task("CNC").id }));
    expect(expectFail(await startTimer({ ...base, taskId: task("CNC").id }))).toMatch(/timer activo/);
    // Con el timer abierto no se puede completar a mano.
    expect(expectFail(await completeTask({ taskId: task("CNC").id }))).toMatch(/timer activo/);

    const open = await prisma.timeEntry.findFirstOrThrow({ where: { endedAt: null } });
    unwrap(await stopTimer({ entryId: open.id }));
    const closed = await prisma.timeEntry.findUniqueOrThrow({ where: { id: open.id } });
    expect(closed.endedAt).not.toBeNull();
    expect(closed.hours).toBeGreaterThanOrEqual(0);
  });
});

describe("solapes y permisos", () => {
  it("rechaza horas que se solapan con otras del mismo usuario, pero no con las de otro", async () => {
    await loginAs(world.users.ana.email);
    unwrap(await logHours("CNC", at("08:00"), 2));

    expect(expectFail(await logHours("CNC", at("09:30"), 1))).toMatch(/Ya tienes horas registradas/);
    expect(await prisma.timeEntry.count()).toBe(1);

    // Pegado justo al final no es solape.
    unwrap(await logHours("CNC", at("10:00"), 0.5));

    await loginAs(world.users.bea.email);
    unwrap(await logHours("CNC", at("08:00"), 2));
    expect(await prisma.timeEntry.count()).toBe(3);
  });

  it("los rangos manuales no pueden solaparse entre sí ni estar en el futuro", async () => {
    await loginAs(world.users.ana.email);
    const t = task("CNC");
    const base = { projectId: lamp.projectId, lampId: lamp.lampId, taskId: t.id, process: "CNC" };

    const overlapping = await createManualEntriesFromRanges({
      ...base,
      ranges: [
        { startedAt: at("08:00"), endedAt: at("10:00") },
        { startedAt: at("09:00"), endedAt: at("11:00") },
      ],
    });
    expectFail(overlapping);

    const future = new Date(Date.now() + 3 * 86_400_000);
    future.setUTCHours(8, 0, 0, 0);
    const futureEnd = new Date(future.getTime() + 3_600_000);
    expectFail(
      await createManualEntriesFromRanges({
        ...base,
        ranges: [{ startedAt: future.toISOString(), endedAt: futureEnd.toISOString() }],
      }),
    );
    expect(await prisma.timeEntry.count()).toBe(0);
  });

  it("un operario no puede fichar en tareas de una nave que no es la suya", async () => {
    await loginAs(world.users.carl.email); // Carl es de N2; la lámpara está en N1
    expect(expectFail(await logHours("CNC", at("08:00"), 1))).toMatch(/acceso a tareas de esa nave/);
    expect(await prisma.timeEntry.count()).toBe(0);
  });

  it("un operario no puede editar ni borrar registros de otro; el admin sí", async () => {
    await loginAs(world.users.ana.email);
    unwrap(await logHours("CNC", at("08:00"), 2));
    const entry = await prisma.timeEntry.findFirstOrThrow();

    await loginAs(world.users.bea.email);
    expect(expectFail(await deleteEntry({ entryId: entry.id }))).toMatch(/permisos/);
    expect(
      expectFail(await updateEntry({ entryId: entry.id, startedAt: at("08:00"), endedAt: at("09:00") })),
    ).toMatch(/permisos/);

    await loginAs(world.users.admin.email);
    unwrap(await updateEntry({ entryId: entry.id, startedAt: at("08:00"), endedAt: at("09:00") }));
    expect((await prisma.timeEntry.findUniqueOrThrow({ where: { id: entry.id } })).hours).toBeCloseTo(1);
  });
});

describe("OT: se cierra y reabre con sus tareas", () => {
  async function completeAll() {
    await loginAs(world.users.ana.email);
    unwrap(await logHours("CNC", at("08:00"), 2.25));
    unwrap(await completeTask({ taskId: task("CNC").id }));
    expect(await workOrderStatus("CNC")).toBe(WorkOrderStatus.CLOSED);
    expect(await workOrderStatus("ENSAMBLAJE")).toBe(WorkOrderStatus.OPEN);
    unwrap(await logHours("ENSAMBLAJE", at("10:15"), 2));
    unwrap(await completeTask({ taskId: task("ENSAMBLAJE").id }));
    await loginAs(world.users.bea.email);
    unwrap(await logHours("PINTURA", at("12:15"), 0.5));
    unwrap(await completeTask({ taskId: task("PINTURA").id }));
  }

  it("completar la última tarea cierra la OT; descompletar una la reabre", async () => {
    await completeAll();
    const closed = await prisma.workOrder.findUniqueOrThrow({ where: { id: lamp.workOrderIdByProcess.PINTURA } });
    expect(closed.status).toBe(WorkOrderStatus.CLOSED);
    expect(closed.closedAt).not.toBeNull();

    unwrap(await uncompleteTask({ taskId: task("PINTURA").id }));
    const reopened = await prisma.workOrder.findUniqueOrThrow({ where: { id: lamp.workOrderIdByProcess.PINTURA } });
    expect(reopened.status).toBe(WorkOrderStatus.OPEN);
    expect(reopened.closedAt).toBeNull();
    expect(await workOrderStatus("CNC")).toBe(WorkOrderStatus.CLOSED);
    await assertWorkOrdersConsistent();
  });

  it("borrar horas de una tarea completada que queda corta la reabre, y la OT con ella", async () => {
    await completeAll();
    const pintura = await prisma.timeEntry.findFirstOrThrow({ where: { process: "PINTURA" } });

    await loginAs(world.users.bea.email);
    unwrap(await deleteEntry({ entryId: pintura.id }));

    expect((await prisma.task.findUniqueOrThrow({ where: { id: task("PINTURA").id } })).isCompleted).toBe(false);
    await assertWorkOrdersConsistent();
  });

  it("recortar horas de una tarea completada mantiene la OT coherente", async () => {
    await completeAll();
    const cnc = await prisma.timeEntry.findFirstOrThrow({ where: { process: "CNC" } });

    await loginAs(world.users.ana.email);
    unwrap(await updateEntry({ entryId: cnc.id, startedAt: at("08:00"), endedAt: at("08:30") }));

    expect((await prisma.task.findUniqueOrThrow({ where: { id: task("CNC").id } })).isCompleted).toBe(false);
    await assertWorkOrdersConsistent();
  });
});

describe("OT agrupada: registrar y completar varias tareas iguales de una vez", () => {
  it("reparte las horas en proporción a lo estimado, completa las tareas y cierra la OT", async () => {
    // Lámpara con 2 unidades: «agrupar idénticas» mete sus dos CNC (2h cada uno) en la misma OT.
    const twin = await createPlannableLamp(world, { name: "Hotel Gemelas", units: 2 });
    const cncTasks = twin.tasks.filter((t) => t.process === "CNC");
    expect(cncTasks).toHaveLength(2);
    const cncOt = { id: twin.workOrderIdByProcess.CNC! };
    expect(new Set(cncTasks.map((t) => t.workOrderId))).toEqual(new Set([cncOt.id]));

    await loginAs(world.users.ana.email);
    unwrap(
      await recordAndCompleteGroupedOtTasks({
        mode: "manualRanges",
        taskId: cncTasks[0]!.id,
        projectId: twin.projectId,
        lampId: twin.lampId,
        process: "CNC",
        quantity: 2,
        ranges: [{ startedAt: at("08:00"), endedAt: at("12:00") }],
      }),
    );

    const entries = await prisma.timeEntry.findMany({ where: { taskId: { in: cncTasks.map((t) => t.id) } } });
    const byTask = new Map<string, number>();
    for (const e of entries) byTask.set(e.taskId!, (byTask.get(e.taskId!) ?? 0) + (e.hours ?? 0));
    expect([...byTask.values()].map((h) => Number(h.toFixed(4)))).toEqual([2, 2]);
    // Los tramos no se solapan entre sí y cubren exactamente las 4h.
    const sorted = entries.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    expect(sorted[0]!.startedAt.toISOString()).toBe(at("08:00"));
    expect(sorted.at(-1)!.endedAt!.toISOString()).toBe(at("12:00"));
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.startedAt.getTime()).toBeGreaterThanOrEqual(sorted[i - 1]!.endedAt!.getTime());
    }

    const tasks = await prisma.task.findMany({ where: { id: { in: cncTasks.map((t) => t.id) } } });
    expect(tasks.every((t) => t.isCompleted)).toBe(true);
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: cncOt.id } })).status).toBe(
      WorkOrderStatus.CLOSED,
    );
  });

  it("deja completar una OT de más de 100 tareas de una vez (260 composites en un pallet)", async () => {
    const big = await createPlannableLamp(world, { name: "Hotel Pallet", units: 260 });
    const cncTasks = big.tasks.filter((t) => t.process === "CNC");
    expect(cncTasks).toHaveLength(260);
    const otId = big.workOrderIdByProcess.CNC!;

    await loginAs(world.users.ana.email);
    unwrap(
      await recordAndCompleteGroupedOtTasks({
        mode: "manualRanges",
        taskId: cncTasks[0]!.id,
        projectId: big.projectId,
        lampId: big.lampId,
        process: "CNC",
        quantity: 260,
        ranges: [{ startedAt: at("08:00"), endedAt: at("12:00") }],
      }),
    );

    expect(await prisma.task.count({ where: { workOrderId: otId, isCompleted: true } })).toBe(260);
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: otId } })).status).toBe(
      WorkOrderStatus.CLOSED,
    );
  });
});

describe("OT con dos operarios (responsable y apoyo)", () => {
  /** 4 ensamblajes en una OT con Ana (responsable) y Bea (apoyo); el CNC previo ya hecho por admin. */
  async function otConDosOperarios(signoffAll: boolean, personKeys: Array<"ana" | "bea"> = ["ana", "bea"]) {
    const big = await createPlannableLamp(world, { name: "Hotel Chapas", units: 4 });
    const cnc = big.tasks.filter((t) => t.process === "CNC");
    await loginAs(world.users.admin.email);
    unwrap(
      await recordAndCompleteGroupedOtTasks({
        mode: "manualRanges",
        taskId: cnc[0]!.id,
        projectId: big.projectId,
        lampId: big.lampId,
        process: "CNC",
        quantity: 4,
        ranges: [{ startedAt: at("07:00"), endedAt: at("08:00") }],
      }),
    );
    const otId = big.workOrderIdByProcess.ENSAMBLAJE!;
    unwrap(await setWorkOrderExecutors({ workOrderId: otId, personIds: personKeys.map((k) => world.people[k].id) }));
    await prisma.task.updateMany({ where: { workOrderId: otId }, data: { signoffAll } });
    return { ...big, otId };
  }

  /** Lo que ve quien registra: primera tarea de la OT que sigue pendiente para esa persona. */
  async function firstPendingFor(otId: string, personId: string) {
    return prisma.task.findFirstOrThrow({
      where: { workOrderId: otId, isCompleted: false, signoffs: { none: { personId } } },
      orderBy: { workOrderSequence: "asc" },
    });
  }

  function registrar(
    ot: Awaited<ReturnType<typeof otConDosOperarios>>,
    taskId: string,
    quantity: number,
    from: string,
    to: string,
  ) {
    return recordAndCompleteGroupedOtTasks({
      mode: "manualRanges",
      taskId,
      projectId: ot.projectId,
      lampId: ot.lampId,
      process: "ENSAMBLAJE",
      quantity,
      ranges: [{ startedAt: at(from), endedAt: at(to) }],
    });
  }

  it("chapas: el segundo operario puede registrar aunque el primero ya terminara 3 de 4, y se cierra al firmar los dos", async () => {
    const ot = await otConDosOperarios(true);
    const done = () => prisma.task.count({ where: { workOrderId: ot.otId, isCompleted: true } });

    await loginAs(world.users.ana.email);
    const first = unwrap(await registrar(ot, (await firstPendingFor(ot.otId, world.people.ana.id)).id, 3, "08:00", "10:00"));
    expect(first.signedOnly).toBe(3); // el aviso al operario no debe decir «completada»
    // Ana firmó 3, pero ninguna se cierra todavía: falta Bea.
    expect(await done()).toBe(0);
    expect(await prisma.taskSignoff.count({ where: { personId: world.people.ana.id } })).toBe(3);

    // A Bea le siguen saliendo las 4 (no solo la que le falta a Ana).
    await loginAs(world.users.bea.email);
    const beaFirst = await firstPendingFor(ot.otId, world.people.bea.id);
    expect(await prisma.task.count({ where: { workOrderId: ot.otId, isCompleted: false, signoffs: { none: { personId: world.people.bea.id } } } })).toBe(4);
    const second = unwrap(await registrar(ot, beaFirst.id, 4, "08:00", "11:00"));
    expect(second.signedOnly).toBe(1); // 3 se cierran; la 4ª solo queda firmada por Bea
    // 3 con las dos firmas se cierran; la 4ª solo tiene la de Bea.
    expect(await done()).toBe(3);
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: ot.otId } })).status).toBe(WorkOrderStatus.OPEN);

    // Ana firma la que falta y se cierra la OT.
    await loginAs(world.users.ana.email);
    unwrap(await registrar(ot, (await firstPendingFor(ot.otId, world.people.ana.id)).id, 1, "10:00", "11:00"));
    expect(await done()).toBe(4);
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: ot.otId } })).status).toBe(WorkOrderStatus.CLOSED);

    // Las horas de los dos quedan en las tareas del proceso.
    const entries = await prisma.timeEntry.findMany({ where: { task: { workOrderId: ot.otId } } });
    const byUser = new Map<string, number>();
    for (const e of entries) byUser.set(e.userId, (byUser.get(e.userId) ?? 0) + (e.hours ?? 0));
    expect(Number((byUser.get(world.users.ana.id) ?? 0).toFixed(2))).toBe(3);
    expect(Number((byUser.get(world.users.bea.id) ?? 0).toFixed(2))).toBe(3);
  });

  it("chapas asignadas por el planning (sin operarios elegidos en la OT): no se cierra hasta que firman las dos personas planificadas", async () => {
    const big = await createPlannableLamp(world, { name: "Hotel Chapas Planning", units: 3 });
    const cnc = big.tasks.filter((t) => t.process === "CNC");
    await loginAs(world.users.admin.email);
    unwrap(
      await recordAndCompleteGroupedOtTasks({
        mode: "manualRanges",
        taskId: cnc[0]!.id,
        projectId: big.projectId,
        lampId: big.lampId,
        process: "CNC",
        quantity: 3,
        ranges: [{ startedAt: at("07:00"), endedAt: at("08:00") }],
      }),
    );
    const otId = big.workOrderIdByProcess.ENSAMBLAJE!;
    await prisma.task.updateMany({ where: { workOrderId: otId }, data: { requiredWorkers: 2, signoffAll: true } });
    // Como hace el solver con requiredWorkers > 1: las dos personas con la tarea en un planning publicado.
    const planning = await prisma.planning.create({
      data: {
        naveId: world.naves.n1.id,
        year: 2026,
        week: 43,
        weekStart: new Date("2026-10-19T00:00:00.000Z"),
        weekEnd: new Date("2026-10-25T00:00:00.000Z"),
        status: "PUBLISHED",
        publishedAt: new Date(),
      },
    });
    const tareas = await prisma.task.findMany({ where: { workOrderId: otId }, orderBy: { workOrderSequence: "asc" } });
    await prisma.planningAssignment.createMany({
      data: tareas.flatMap((t, i) =>
        [world.people.ana.id, world.people.bea.id].map((personId) => ({
          planningId: planning.id,
          taskId: t.id,
          personId,
          date: new Date("2026-10-20T00:00:00.000Z"),
          startSlot: i,
          endSlot: i + 1,
          hours: 1,
          process: "ENSAMBLAJE",
        })),
      ),
    });
    expect(await prisma.workOrderExecutor.count({ where: { workOrderId: otId } })).toBe(0);
    const ot = { projectId: big.projectId, lampId: big.lampId, otId } as Parameters<typeof registrar>[0];
    const done = () => prisma.task.count({ where: { workOrderId: otId, isCompleted: true } });

    await loginAs(world.users.ana.email);
    unwrap(await registrar(ot, (await firstPendingFor(otId, world.people.ana.id)).id, 2, "08:00", "10:00"));
    expect(await done()).toBe(0); // falta Bea

    await loginAs(world.users.bea.email);
    // A Bea le siguen saliendo las 3, aunque Ana ya terminara 2.
    expect(await prisma.task.count({ where: { workOrderId: otId, isCompleted: false, signoffs: { none: { personId: world.people.bea.id } } } })).toBe(3);
    unwrap(await registrar(ot, (await firstPendingFor(otId, world.people.bea.id)).id, 3, "08:00", "11:00"));
    expect(await done()).toBe(2); // las dos con ambas firmas; la 3ª solo con la de Bea

    await loginAs(world.users.ana.email);
    unwrap(await registrar(ot, (await firstPendingFor(otId, world.people.ana.id)).id, 1, "10:00", "11:00"));
    expect(await done()).toBe(3);
  });

  it("firman todos pero esta OT de chapas la hace una sola persona: la cierra ella sola", async () => {
    const ot = await otConDosOperarios(true, ["ana"]);
    await loginAs(world.users.ana.email);
    unwrap(await registrar(ot, (await firstPendingFor(ot.otId, world.people.ana.id)).id, 4, "08:00", "11:00"));
    expect(await prisma.task.count({ where: { workOrderId: ot.otId, isCompleted: true } })).toBe(4);
    expect(await prisma.taskSignoff.count()).toBe(0);
  });

  /** Cuántas tareas de la OT le siguen saliendo a esta persona. */
  function pendingFor(otId: string, personId: string) {
    return prisma.task.count({ where: { workOrderId: otId, isCompleted: false, signoffs: { none: { personId } } } });
  }

  async function hoursOf(otId: string, userId: string) {
    const rows = await prisma.timeEntry.findMany({ where: { userId, task: { workOrderId: otId } } });
    return Number(rows.reduce((sum, e) => sum + (e.hours ?? 0), 0).toFixed(2));
  }

  /** Inicia el timer de quien ha entrado y lo adelanta una hora, como si llevara ese rato en marcha. */
  async function timerDesdeHaceUnaHora(ot: Awaited<ReturnType<typeof otConDosOperarios>>, taskId: string, userId: string) {
    unwrap(await startTimer({ projectId: ot.projectId, lampId: ot.lampId, taskId, process: "ENSAMBLAJE" }));
    const open = await prisma.timeEntry.findFirstOrThrow({ where: { userId, endedAt: null } });
    await prisma.timeEntry.update({
      where: { id: open.id },
      data: { startedAt: new Date(Date.now() - 3_600_000) },
    });
    return open.id;
  }

  it("tarea normal: la puede cerrar el apoyo o el responsable, con «Completar», registro manual o varias a la vez", async () => {
    const ot = await otConDosOperarios(false);

    // Apoyo, «Completar 1».
    await loginAs(world.users.bea.email);
    const first = await firstPendingFor(ot.otId, world.people.bea.id);
    expect(unwrap(await completeTask({ taskId: first.id })).signedOnly).toBe(0);
    expect(await pendingFor(ot.otId, world.people.ana.id)).toBe(3); // a Ana ya no le sale
    expect(await pendingFor(ot.otId, world.people.bea.id)).toBe(3);

    // Responsable, registro manual con «completar al guardar».
    await loginAs(world.users.ana.email);
    unwrap(
      await createManualEntriesFromRanges({
        projectId: ot.projectId,
        lampId: ot.lampId,
        taskId: (await firstPendingFor(ot.otId, world.people.ana.id)).id,
        process: "ENSAMBLAJE",
        markCompleted: true,
        ranges: [{ startedAt: at("08:00"), endedAt: at("09:00") }],
      }),
    );
    expect(await pendingFor(ot.otId, world.people.bea.id)).toBe(2); // ni a Bea la de Ana

    // Apoyo, registro manual de una y luego de las que quedan.
    await loginAs(world.users.bea.email);
    unwrap(
      await createManualEntriesFromRanges({
        projectId: ot.projectId,
        lampId: ot.lampId,
        taskId: (await firstPendingFor(ot.otId, world.people.bea.id)).id,
        process: "ENSAMBLAJE",
        markCompleted: true,
        ranges: [{ startedAt: at("08:00"), endedAt: at("10:00") }],
      }),
    );
    unwrap(await registrar(ot, (await firstPendingFor(ot.otId, world.people.bea.id)).id, 1, "10:00", "11:00"));

    expect(await pendingFor(ot.otId, world.people.ana.id)).toBe(0);
    expect(await prisma.taskSignoff.count()).toBe(0);
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: ot.otId } })).status).toBe(WorkOrderStatus.CLOSED);
    expect(await hoursOf(ot.otId, world.users.ana.id)).toBe(1);
    expect(await hoursOf(ot.otId, world.users.bea.id)).toBe(3);
  });

  it("tarea normal: el apoyo puede registrar horas sin cerrarla, y cerrar varias con el timer", async () => {
    const ot = await otConDosOperarios(false);
    await loginAs(world.users.bea.email);
    const first = await firstPendingFor(ot.otId, world.people.bea.id);
    unwrap(
      await createManualEntriesFromRanges({
        projectId: ot.projectId,
        lampId: ot.lampId,
        taskId: first.id,
        process: "ENSAMBLAJE",
        markCompleted: false,
        ranges: [{ startedAt: at("08:00"), endedAt: at("09:00") }],
      }),
    );
    expect(await pendingFor(ot.otId, world.people.bea.id)).toBe(4);

    const timerId = await timerDesdeHaceUnaHora(ot, first.id, world.users.bea.id);
    unwrap(
      await recordAndCompleteGroupedOtTasks({ mode: "timer", taskId: first.id, timerEntryId: timerId, quantity: 4 }),
    );
    expect(await pendingFor(ot.otId, world.people.ana.id)).toBe(0);
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: ot.otId } })).status).toBe(WorkOrderStatus.CLOSED);
    expect(await hoursOf(ot.otId, world.users.bea.id)).toBeCloseTo(2, 0);
  });

  it("tarea normal: si el apoyo cierra con el timer del responsable en marcha, el responsable lo para y conserva sus horas", async () => {
    const ot = await otConDosOperarios(false);
    await loginAs(world.users.ana.email);
    const first = await firstPendingFor(ot.otId, world.people.ana.id);
    const timerId = await timerDesdeHaceUnaHora(ot, first.id, world.users.ana.id);

    await loginAs(world.users.bea.email);
    unwrap(await registrar(ot, first.id, 4, "08:00", "12:00"));
    expect(await pendingFor(ot.otId, world.people.ana.id)).toBe(0);
    // El timer de Ana sigue abierto: cerrar la tarea no lo toca.
    expect((await prisma.timeEntry.findUniqueOrThrow({ where: { id: timerId } })).endedAt).toBeNull();

    await loginAs(world.users.ana.email);
    unwrap(await stopTimer({ entryId: timerId }));
    const stopped = await prisma.timeEntry.findUniqueOrThrow({ where: { id: timerId } });
    expect(stopped.taskId).toBe(first.id);
    expect(stopped.endedAt).not.toBeNull();
    expect(await hoursOf(ot.otId, world.users.ana.id)).toBeCloseTo(1, 0);
    expect(await hoursOf(ot.otId, world.users.bea.id)).toBe(4);
    // Parar el timer no reabre nada.
    expect((await prisma.task.findUniqueOrThrow({ where: { id: first.id } })).isCompleted).toBe(true);
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id: ot.otId } })).status).toBe(WorkOrderStatus.CLOSED);
  });
});

describe("timer: no se inicia si ya hay horas registradas por delante", () => {
  it("rechaza iniciar el timer con un registro que acaba después de ahora, y lo permite sin él", async () => {
    await loginAs(world.users.ana.email);
    const cnc = task("CNC");
    const start = () =>
      startTimer({ projectId: lamp.projectId, lampId: lamp.lampId, taskId: cnc.id, process: "CNC" });

    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const entry = unwrap(
      await createManualEntry({
        projectId: lamp.projectId,
        lampId: lamp.lampId,
        taskId: cnc.id,
        process: "CNC",
        startedAt: future,
        hours: 1,
      }),
    );
    void entry;
    expect(expectFail(await start())).toContain("horas registradas");
    expect(await prisma.timeEntry.count({ where: { endedAt: null } })).toBe(0);

    await prisma.timeEntry.deleteMany({});
    unwrap(await start());
    expect(await prisma.timeEntry.count({ where: { endedAt: null } })).toBe(1);
  });
});
