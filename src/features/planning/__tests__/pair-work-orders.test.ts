import { describe, expect, it, vi } from "vitest";
import type { SolverInput } from "../engine/solver-types";
import type { EngineAssignment, EngineTask } from "../engine/types";
import { defaultWeeklyTemplate } from "../engine/slots/person-schedule";
import { planSupportSlots, reservePairs, solveWithPairs, type WorkOrderPair } from "../pair-work-orders";

const weekStart = new Date("2026-05-04T00:00:00.000Z");
const day = (offset: number) => new Date(weekStart.getTime() + offset * 86_400_000);

const task = (id: string, extra: Partial<EngineTask> = {}): EngineTask => ({
  id,
  projectId: "pr",
  projectPriority: 0,
  deadlineCurveExponent: 1,
  overduePenaltyMultiplier: 1,
  projectDeliveryDate: null,
  lampId: `lamp-${id}`,
  order: 0,
  process: "CNC",
  pendingHours: 4,
  naveId: "n1",
  workOrderId: null,
  ownerPersonId: null,
  ...extra,
});
const at = (taskId: string, personId: string, startSlot: number, endSlot: number, offset = 0): EngineAssignment => ({
  taskId,
  personId,
  date: day(offset),
  startSlot,
  endSlot,
  hours: endSlot - startSlot,
  process: "CNC",
  isAfternoon: false,
});
const person = (id: string, naveId = "n1") => ({
  id,
  iniciales: id,
  naveId,
  primary: ["CNC"],
  fallback: [],
  capacityHours: 8,
  hourlyRate: 1,
  overtimeHourlyRate: 1,
});

const pair: WorkOrderPair = { workOrderId: "wo", responsibleId: "sk", supportId: "ia" };
const tasks = [task("ot", { workOrderId: "wo", ownerPersonId: "sk" }), task("other")];

const input = (extra: Partial<SolverInput> = {}) =>
  ({
    weekStart,
    processes: [{ code: "CNC", waitHours: 12 }],
    people: [person("sk"), person("ia"), person("x")],
    tasks,
    absences: [],
    holidays: [],
    weights: {},
    weeklyByPerson: new Map(["sk", "ia", "x"].map((id) => [id, defaultWeeklyTemplate()])),
    overridesByPerson: new Map(),
    firstSchedulableDayIndex: 0,
    fixedAssignments: [],
    bookedHours: [],
    busySlots: [],
    ...extra,
  }) as SolverInput;

const solved = (assignments: EngineAssignment[], unscheduledHours = 0) => ({
  assignments,
  warnings: [],
  unscheduledHours,
});
const COLLIDING = solved([at("ot", "sk", 0, 4), at("other", "ia", 2, 6)]);
const TOGETHER = solved([
  { ...at("ot", "sk", 0, 4), process: "CNC#wo" },
  { ...at("ot", "ia", 0, 4), process: "CNC#wo" },
  at("other", "ia", 4, 8),
]);

describe("planSupportSlots", () => {
  const collides = (assignments: EngineAssignment[], pairs = [pair], list = tasks) =>
    planSupportSlots(assignments, list, pairs).map((p) => p.collides);

  it("choca si el apoyo tiene otra tarea a esa hora; no si es otro día, a continuación o la misma tarea", () => {
    expect(collides(COLLIDING.assignments)).toEqual([true]);
    expect(collides([at("ot", "sk", 0, 4), at("other", "ia", 4, 8)])).toEqual([false]);
    expect(collides([at("ot", "sk", 0, 4), at("other", "ia", 0, 4, 1)])).toEqual([false]);
    expect(collides([at("ot", "sk", 0, 4), at("ot", "ia", 0, 4)])).toEqual([false]);
  });

  it("choca con el apoyo que haga falta en otra OT", () => {
    const second: WorkOrderPair = { workOrderId: "wo2", responsibleId: "x", supportId: "ia" };
    const both = [...tasks, task("ot2", { workOrderId: "wo2", ownerPersonId: "x" })];
    const at2 = (start: number) => [at("ot", "sk", 0, 4), at("ot2", "x", start, start + 4)];
    expect(collides(at2(2), [pair, second], both)).toEqual([true, true]);
    expect(collides(at2(4), [pair, second], both)).toEqual([false, false]);
  });

  it("las franjas del apoyo son las del responsable; las chapas quedan fuera", () => {
    expect(planSupportSlots([at("ot", "sk", 0, 4)], tasks, [pair])[0]!.slots).toEqual([
      { taskId: "ot", personId: "ia", date: day(0), startSlot: 0, endSlot: 4 },
    ]);
    const chapas = [task("ot", { workOrderId: "wo", requiredWorkers: 2 })];
    expect(planSupportSlots([at("ot", "sk", 0, 4)], chapas, [pair])[0]!.slots).toEqual([]);
  });
});

describe("reservePairs", () => {
  it("la OT pasa a necesitar a los dos a la vez y nadie más puede hacerla; el resto no cambia", () => {
    const reserved = reservePairs(input(), [pair]);
    expect(reserved.tasks[0]).toMatchObject({ process: "CNC#wo", requiredWorkers: 2, ownerPersonId: null });
    expect(reserved.tasks[1]).toEqual(tasks[1]);
    expect(reserved.processes).toContainEqual({ code: "CNC#wo", waitHours: 12 });
    expect(reserved.people.filter((p) => p.primary.includes("CNC#wo")).map((p) => p.id)).toEqual(["sk", "ia"]);
  });
});

describe("solveWithPairs", () => {
  const run = async (responses: Array<ReturnType<typeof solved> | Error>, given = input()) => {
    const solve = vi.fn(async () => {
      const next = responses.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    return { outcome: await solveWithPairs(given, [pair], solve), solve };
  };

  it("sin choque, una sola pasada", async () => {
    const { outcome, solve } = await run([solved([at("ot", "sk", 0, 4), at("other", "ia", 4, 8)])]);
    expect(solve).toHaveBeenCalledTimes(1);
    expect(outcome.tasks).toBe(tasks);
  });

  it("con choque, se queda con la segunda, con el proceso real y el tope de dos operarios", async () => {
    const { outcome, solve } = await run([COLLIDING, TOGETHER]);
    expect(solve).toHaveBeenCalledTimes(2);
    expect(outcome.result.assignments.map((a) => [a.taskId, a.personId, a.process])).toEqual([
      ["ot", "sk", "CNC"],
      ["ot", "ia", "CNC"],
      ["other", "ia", "CNC"],
    ]);
    expect(outcome.tasks[0]!.requiredWorkers).toBe(2);
  });

  it.each([
    ["falla", new Error("sin tiempo")],
    ["deja más horas sin colocar", { ...TOGETHER, unscheduledHours: 1 }],
  ])("si la segunda %s, la primera", async (_name, second) => {
    const { outcome } = await run([COLLIDING, second]);
    expect(outcome.result).toBe(COLLIDING);
    expect(outcome.tasks).toBe(tasks);
  });

  it("si la segunda no evita ningún choque, la primera", async () => {
    // El apoyo de la otra OT es de otra nave: no se puede reservar y choca en las dos.
    const unreservable: WorkOrderPair = { workOrderId: "wo2", responsibleId: "x", supportId: "z" };
    const given = input({
      tasks: [...tasks, task("ot2", { workOrderId: "wo2", ownerPersonId: "x" })],
      people: [person("sk"), person("ia"), person("x"), person("z", "n2")],
    });
    const clash = [at("ot2", "x", 0, 4), at("other", "z", 0, 4)];
    const first = solved([at("ot", "sk", 0, 4), ...clash]);
    const solve = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(solved([...TOGETHER.assignments.slice(0, 2), ...clash]));
    const outcome = await solveWithPairs(given, [pair, unreservable], solve);
    expect(solve).toHaveBeenCalledTimes(2);
    expect(outcome.result).toBe(first);
  });

  it.each([
    ["el apoyo está ausente toda la semana", {
      absences: [0, 1, 2, 3, 4].map((d) => ({
        personId: "ia",
        date: day(d),
        hours: 8,
        blockStartMinutes: 0,
        blockEndMinutes: 1440,
      })),
    }],
    ["el apoyo no tiene hueco libre", {
      busySlots: [0, 1, 2, 3, 4].map((d) => ({ personId: "ia", date: day(d), startSlot: 0, endSlot: 8, hours: 8 })),
    }],
    ["el apoyo es de otra nave", { people: [person("sk"), person("ia", "n2"), person("x")] }],
  ])("no lo intenta si %s", async (_name, extra) => {
    const { outcome, solve } = await run([COLLIDING], input(extra));
    expect(solve).toHaveBeenCalledTimes(1);
    expect(outcome.result).toBe(COLLIDING);
  });
});
