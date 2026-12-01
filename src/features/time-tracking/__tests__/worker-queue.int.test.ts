import { beforeEach, describe, expect, it } from "vitest";
import { PlanningStatus, Role, TaskSystemKind } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { isoWeek } from "@/lib/week";
import { resolvePlanningViewMode, type PlanningViewMode } from "@/features/planning/planning-visibility";
import { completeTask, createManualEntriesFromRanges, startTimer, stopTimer } from "@/features/time-tracking/actions";
import { loadWorkerQueue, plannedSlotLabel } from "@/features/time-tracking/worker-queue";
import { buildWorld, createPlannableLamp, loginAs, unwrap, type World } from "@/test/integration/world";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
// Hoy, martes 1/12/2026, de la semana del lunes 30/11.
const TODAY = "2026-12-01";
const THIS_WEEK = "2026-11-30";
const NEXT_WEEK = "2026-12-07";
const LAST_WEEK = "2026-11-23";
const TWO_WEEKS_AGO = "2026-11-16";

type PersonKey = "ana" | "bea";

let world: World;
let lamp: Awaited<ReturnType<typeof createPlannableLamp>>;
let cncId: string;

beforeEach(async () => {
  world = await buildWorld();
  lamp = await createPlannableLamp(world, { units: 3 });
  cncId = cnc(0).id;
});

const cnc = (i: number) => lamp.tasks.filter((t) => t.process === "CNC")[i]!;

/** Planning de la nave 1 para una semana (o el que ya haya) con estas asignaciones. */
async function plan(
  week: string,
  rows: { taskId: string; person: PersonKey; date?: string; startSlot?: number }[],
  status: PlanningStatus = PlanningStatus.PUBLISHED,
) {
  const weekStart = day(week);
  const iso = isoWeek(weekStart);
  const key = { naveId: world.naves.n1.id, year: iso.year, week: iso.week };
  const planning = await prisma.planning.upsert({
    where: { naveId_year_week: key },
    update: {},
    create: {
      ...key,
      weekStart,
      weekEnd: new Date(weekStart.getTime() + 6 * 86_400_000),
      status,
      publishedAt: status === PlanningStatus.PUBLISHED ? weekStart : null,
    },
  });
  await prisma.planningAssignment.createMany({
    data: rows.map((r) => ({
      planningId: planning.id,
      taskId: r.taskId,
      personId: world.people[r.person].id,
      date: day(r.date ?? week),
      startSlot: r.startSlot ?? 0,
      endSlot: (r.startSlot ?? 0) + 2,
      hours: 2,
      process: "CNC",
    })),
  });
}

function queueOf(
  person: PersonKey,
  opts: { viewMode?: PlanningViewMode; naveScope?: string[] | null; today?: string } = {},
) {
  return loadWorkerQueue(prisma, {
    personId: world.people[person].id,
    today: day(opts.today ?? TODAY),
    // Lo que resuelve la pantalla para un operario, aunque tenga la cookie «+ borrador».
    viewMode: opts.viewMode ?? resolvePlanningViewMode(Role.OPERARIO, "include_draft"),
    naveScope: opts.naveScope === undefined ? [world.naves.n1.id] : opts.naveScope,
  });
}

const ids = async (...args: Parameters<typeof queueOf>) => (await queueOf(...args)).map((i) => i.task.id);

describe("cola de Mis horas: tareas retrasadas", () => {
  it("lo publicado en una semana pasada y sin hacer sale primero, marcado y con fecha completa", async () => {
    await plan(THIS_WEEK, [{ taskId: cnc(1).id, person: "ana", date: "2026-11-30" }]);
    await plan(LAST_WEEK, [{ taskId: cncId, person: "ana", date: "2026-11-24", startSlot: 1 }]);
    await plan(TWO_WEEKS_AGO, [{ taskId: cnc(2).id, person: "ana", date: "2026-11-20" }]);

    const queue = await queueOf("ana");
    expect(queue.map((i) => [i.task.id, i.isOverdue, i.isSubstitute])).toEqual([
      [cnc(2).id, true, false], // la más antigua, la primera
      [cncId, true, false],
      [cnc(1).id, false, false],
    ]);
    expect(queue[1]!.slots).toEqual([{ date: day("2026-11-24"), startSlot: 1, endSlot: 3 }]);
    expect(plannedSlotLabel(queue[1]!.slots[0]!, true)).toMatch(/^mar 24\/11\/2026 \d?\d:00–\d\d:00$/);
    expect(plannedSlotLabel(queue[2]!.slots[0]!)).toMatch(/^lun \d?\d:00–\d\d:00$/);
    expect(await ids("bea")).toEqual([]);
  });

  it("el borrador de una semana pasada sigue oculto para el operario (y visible con «+ borrador»)", async () => {
    await plan(LAST_WEEK, [{ taskId: cncId, person: "ana" }], PlanningStatus.DRAFT);
    expect(await ids("ana")).toEqual([]);
    expect(await ids("ana", { viewMode: "include_draft" })).toEqual([cncId]);
  });

  it("no salen las completadas, las de proyecto inactivo, las de otra nave ni las imprevistas", async () => {
    await plan(LAST_WEEK, [{ taskId: cncId, person: "ana" }]);
    expect(await ids("ana")).toEqual([cncId]);
    expect(await ids("ana", { naveScope: [world.naves.n2.id] })).toEqual([]);
    expect(await ids("ana", { naveScope: [] })).toEqual([]);
    expect(await ids("ana", { naveScope: null })).toEqual([cncId]);

    await prisma.task.update({ where: { id: cncId }, data: { isCompleted: true } });
    expect(await ids("ana")).toEqual([]);
    await prisma.task.update({ where: { id: cncId }, data: { isCompleted: false, systemKind: TaskSystemKind.AD_HOC } });
    expect(await ids("ana")).toEqual([]);
    await prisma.task.update({ where: { id: cncId }, data: { systemKind: null } });
    await prisma.project.update({ where: { id: lamp.projectId }, data: { isActive: false } });
    expect(await ids("ana")).toEqual([]);
  });

  it("firman todos: la que ya firmé no sale; al otro le sigue saliendo", async () => {
    await prisma.task.update({ where: { id: cncId }, data: { signoffAll: true } });
    await plan(LAST_WEEK, [
      { taskId: cncId, person: "ana" },
      { taskId: cncId, person: "bea" },
    ]);
    await prisma.taskSignoff.create({ data: { taskId: cncId, personId: world.people.ana.id } });
    expect(await ids("ana")).toEqual([]);
    expect(await ids("bea")).toEqual([cncId]);
  });

  it("replanificada a otra persona esta semana o en una posterior: solo le sale a la nueva", async () => {
    await plan(LAST_WEEK, [
      { taskId: cncId, person: "ana" },
      { taskId: cnc(1).id, person: "ana" },
    ]);
    await plan(THIS_WEEK, [{ taskId: cncId, person: "bea" }]);
    await plan(NEXT_WEEK, [{ taskId: cnc(1).id, person: "bea" }]);
    expect(await ids("ana")).toEqual([]);
    expect(await ids("bea")).toEqual([cncId, cnc(1).id]);
  });

  it("si la replanificación está en borrador, para el operario sigue mandando la publicada", async () => {
    await plan(LAST_WEEK, [{ taskId: cncId, person: "ana" }]);
    await plan(THIS_WEEK, [{ taskId: cncId, person: "bea" }], PlanningStatus.DRAFT);
    expect(await ids("ana")).toEqual([cncId]);
    expect(await ids("bea")).toEqual([]);
    expect(await ids("ana", { viewMode: "include_draft" })).toEqual([]);
  });

  it("replanificada a mí: sale una sola vez, con la franja nueva y sin marcar como retrasada", async () => {
    await plan(TWO_WEEKS_AGO, [{ taskId: cncId, person: "ana" }]);
    await plan(LAST_WEEK, [{ taskId: cncId, person: "ana" }]);
    await plan(THIS_WEEK, [{ taskId: cncId, person: "ana", date: "2026-12-02" }]);
    const queue = await queueOf("ana");
    expect(queue.map((i) => [i.task.id, i.isOverdue])).toEqual([[cncId, false]]);
    expect(queue[0]!.slots.map((s) => s.date)).toEqual([day("2026-12-02")]);
  });

  it("entre semanas pasadas manda la última: sale una vez, con esa franja y a quien la tenía entonces", async () => {
    await plan(TWO_WEEKS_AGO, [
      { taskId: cncId, person: "ana" },
      { taskId: cnc(1).id, person: "ana" },
    ]);
    await plan(LAST_WEEK, [
      { taskId: cncId, person: "bea" },
      { taskId: cnc(1).id, person: "ana", date: "2026-11-25", startSlot: 4 },
      { taskId: cnc(1).id, person: "ana", date: "2026-11-25" },
      { taskId: cnc(1).id, person: "bea", date: "2026-11-26" },
    ]);
    const ana = await queueOf("ana");
    expect(ana.map((i) => i.task.id)).toEqual([cnc(1).id]);
    expect(ana[0]!.slots.map((s) => [s.date, s.startSlot])).toEqual([
      [day("2026-11-25"), 0],
      [day("2026-11-25"), 4],
    ]);
    // Los dos que la tenían en esa última semana la ven.
    expect(await ids("bea")).toEqual([cncId, cnc(1).id]);
  });

  it("las de días pasados de la semana en curso salen como siempre, sin marcar", async () => {
    await plan(THIS_WEEK, [{ taskId: cncId, person: "ana", date: "2026-11-30" }]);
    expect((await queueOf("ana")).map((i) => [i.task.id, i.isOverdue])).toEqual([[cncId, false]]);
    // La semana siguiente, sin replanificar, ya es retrasada.
    expect((await queueOf("ana", { today: NEXT_WEEK })).map((i) => [i.task.id, i.isOverdue])).toEqual([[cncId, true]]);
  });

  it("dentro de la semana también manda la nueva: lo del lunes de Ana pasa a Bea el jueves", async () => {
    await plan(THIS_WEEK, [
      { taskId: cncId, person: "ana", date: "2026-11-30" },
      { taskId: cncId, person: "bea", date: "2026-12-03" },
    ]);
    const on = (today: string) => Promise.all([ids("ana", { today }), ids("bea", { today })]);
    expect(await on("2026-11-30")).toEqual([[cncId], [cncId]]); // el lunes las dos la tienen por delante
    expect(await on("2026-12-02")).toEqual([[], [cncId]]);
    expect(await on("2026-12-03")).toEqual([[], [cncId]]); // hoy incluido
  });

  it("quien conserva una fila de hoy en adelante mantiene también sus franjas pasadas", async () => {
    await plan(THIS_WEEK, [
      { taskId: cncId, person: "ana", date: "2026-11-30" },
      { taskId: cncId, person: "ana", date: "2026-12-03" },
      { taskId: cncId, person: "bea", date: "2026-12-03", startSlot: 2 },
    ]);
    const [item] = await queueOf("ana", { today: "2026-12-02" });
    expect(item!.isOverdue).toBe(false);
    expect(item!.slots.map((s) => s.date)).toEqual([day("2026-11-30"), day("2026-12-03")]);
    expect(await ids("bea", { today: "2026-12-02" })).toEqual([cncId]);
  });

  it("si la nueva está en borrador, quien la tenía el lunes la sigue viendo", async () => {
    await plan(THIS_WEEK, [{ taskId: cncId, person: "ana", date: "2026-11-30" }]);
    await plan(NEXT_WEEK, [{ taskId: cncId, person: "bea" }], PlanningStatus.DRAFT);
    expect(await ids("ana", { today: "2026-12-02" })).toEqual([cncId]);
    expect(await ids("ana", { today: "2026-12-02", viewMode: "include_draft" })).toEqual([]);
  });

  it("si la cubre un sustituto, la retrasada le sale a él (una vez) y no al titular", async () => {
    await plan(LAST_WEEK, [{ taskId: cncId, person: "ana" }]);
    await prisma.taskParticipant.create({ data: { taskId: cncId, personId: world.people.bea.id } });
    expect(await ids("ana")).toEqual([]);
    expect((await queueOf("bea")).map((i) => [i.task.id, i.isSubstitute, i.isOverdue])).toEqual([[cncId, true, false]]);
  });

  it("timer, completar y registro manual funcionan con las retrasadas, y al completarlas dejan la cola de todos", async () => {
    await plan(LAST_WEEK, [
      { taskId: cncId, person: "ana" },
      { taskId: cncId, person: "bea" },
      { taskId: cnc(1).id, person: "ana", startSlot: 2 },
    ]);
    const base = { projectId: lamp.projectId, lampId: lamp.lampId, process: "CNC" };
    expect(await ids("bea")).toEqual([cncId]);
    expect(await ids("ana")).toEqual([cncId, cnc(1).id]);

    await loginAs(world.users.ana.email);
    unwrap(await startTimer({ ...base, taskId: cncId }));
    const open = await prisma.timeEntry.findFirstOrThrow({ where: { endedAt: null } });
    unwrap(await stopTimer({ entryId: open.id }));
    unwrap(await completeTask({ taskId: cncId }));
    expect(await ids("bea")).toEqual([]);
    expect(await ids("ana")).toEqual([cnc(1).id]);

    unwrap(
      await createManualEntriesFromRanges({
        ...base,
        taskId: cnc(1).id,
        markCompleted: true,
        ranges: [{ startedAt: "2026-11-24T08:00:00.000Z", endedAt: "2026-11-24T10:00:00.000Z" }],
      }),
    );
    expect(await ids("ana")).toEqual([]);
  });

  it("sin ficha de persona no hay cola", async () => {
    await plan(LAST_WEEK, [{ taskId: cncId, person: "ana" }]);
    expect(
      await loadWorkerQueue(prisma, { personId: null, today: day(TODAY), viewMode: "published_only", naveScope: null }),
    ).toEqual([]);
  });
});
