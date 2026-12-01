import { describe, expect, it } from "vitest";
import { chooseOwners, type ChooseOwnersArgs, type OwnerTask } from "../choose-owners";

const workOrder = { status: "OPEN", number: "OT0001-2026" };
const task = (id: string, extra: Partial<OwnerTask> = {}): OwnerTask => ({
  id,
  process: "CNC",
  naveId: "n1",
  requiredWorkers: 1,
  workOrderId: "wo-1",
  workOrder,
  ...extra,
});
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const planned = (taskId: string, personId: string, iso: string) => ({ taskId, personId, date: day(iso), endSlot: 2 });

function choose(args: Partial<ChooseOwnersArgs<OwnerTask>>) {
  return chooseOwners({
    tasks: [task("t1"), task("t2")],
    pendingTaskIds: new Set(["t2"]),
    manualOwnerByWorkOrder: new Map(),
    doneHoursByTaskPerson: new Map(),
    plannedRows: [],
    today: day("2026-05-06"),
    isAvailable: () => true,
    hasSpecialty: () => true,
    labelOf: (id) => id.toUpperCase(),
    ...args,
  });
}

const done = new Map([
  ["t1", new Map([["bea", 2]])], // completada
  ["t2", new Map([["ana", 1]])],
]);

describe("chooseOwners", () => {
  it("manda quien más horas lleva en la OT, contando las completadas, y avisa", () => {
    const result = choose({ doneHoursByTaskPerson: done, plannedRows: [planned("t2", "ana", "2026-05-06")] });
    expect(result.ownerByTask).toEqual(new Map([["t2", "bea"]]));
    expect(result.warnings).toEqual([
      "OT OT0001-2026: han trabajado o están planificados varios operarios (BEA, ANA); lo pendiente va a BEA.",
    ]);
  });

  it("sin horas, el último planificado", () => {
    const plannedRows = [planned("t1", "ana", "2026-05-04"), planned("t1", "bea", "2026-05-05")];
    const result = choose({ plannedRows });
    expect(result.ownerByTask.get("t2")).toBe("bea");
    expect(result.warnings).toEqual([]); // lo pasado es historia
  });

  it.each([
    ["no está disponible", { isAvailable: (id: string) => id !== "bea" }],
    ["no tiene la especialidad", { hasSpecialty: (id: string) => id !== "bea" }],
  ])("si el primero %s, pasa al siguiente y avisa", (_name, extra) => {
    const result = choose({ doneHoursByTaskPerson: done, ...extra });
    expect(result.ownerByTask.get("t2")).toBe("ana");
    expect(result.warnings).toEqual(["OT OT0001-2026: BEA no puede esta semana; lo pendiente pasa a ANA."]);
  });

  it("si no puede ninguno, lo reparte el solver", () => {
    const result = choose({ doneHoursByTaskPerson: done, isAvailable: () => false });
    expect(result.ownerByTask.size).toBe(0);
    expect(result.blockedTaskIds.size).toBe(0);
    expect(result.warnings).toHaveLength(1);
  });

  it("el elegido a mano manda; si no está, no se sustituye", () => {
    const manualOwnerByWorkOrder = new Map([["wo-1", "carl"]]);
    const ok = choose({ doneHoursByTaskPerson: done, manualOwnerByWorkOrder });
    expect(ok.ownerByTask.get("t2")).toBe("carl");
    expect(ok.warnings).toEqual([]);

    const away = choose({
      doneHoursByTaskPerson: done,
      manualOwnerByWorkOrder,
      isAvailable: (id) => id !== "carl",
    });
    expect(away.ownerByTask.size).toBe(0);
    expect(away.blockedTaskIds).toEqual(new Set(["t2"]));
    expect(away.warnings[0]).toMatch(/CARL \(elegido a mano\) no está disponible/);
  });

  it("todas las pendientes de una OT van a la misma persona; las de dos operarios quedan fuera", () => {
    const result = choose({
      tasks: [task("t1"), task("t2"), task("chapas", { requiredWorkers: 2 })],
      pendingTaskIds: new Set(["t1", "t2", "chapas"]),
      doneHoursByTaskPerson: done,
    });
    expect(result.ownerByTask).toEqual(
      new Map([
        ["t1", "bea"],
        ["t2", "bea"],
      ]),
    );
  });

  it("sin OT abierta cada tarea sigue con quien la llevaba, sin avisos de OT", () => {
    const result = choose({
      tasks: [
        task("t1", { workOrder: { status: "CLOSED", number: "OT0001-2026" } }),
        task("t2", { workOrderId: null, workOrder: null }),
      ],
      pendingTaskIds: new Set(["t1", "t2"]),
      doneHoursByTaskPerson: done,
      isAvailable: (id) => id !== "ana",
    });
    expect(result.ownerByTask).toEqual(new Map([["t1", "bea"]]));
    expect(result.warnings).toEqual([]);
  });
});
