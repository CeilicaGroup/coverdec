import { describe, expect, it } from "vitest";
import { solverCandidates, unstaffedReason } from "../unstaffed-tasks";

const person = (id: string, primary: string[], fallback: string[] = [], naveId = "n1") => ({
  id,
  iniciales: id.toUpperCase(),
  naveId,
  primary,
  fallback,
  capacityHours: 8,
  hourlyRate: 1,
  overtimeHourlyRate: 1,
});
const people = [
  person("ana", ["CNC"], ["ENS"]),
  person("bea", ["PINT"], ["ENS"]),
  person("carl", ["CNC"], [], "n2"),
];
const label = (id: string) => id.toUpperCase();
const reason = (process: string, hasRoom: (id: string) => boolean, requiredWorkers = 1) =>
  unstaffedReason({ process, naveId: "n1", requiredWorkers }, people, hasRoom, label);

describe("solverCandidates", () => {
  it("los de la nave, responsables antes que apoyo, como mucho tres; las de horas, cualquiera", () => {
    const many = [person("z", [], ["X"]), ...["a", "b", "c"].map((id) => person(id, ["X"]))];
    expect(solverCandidates(many, "X", "n1").map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(solverCandidates(people, "ENS", "n1").map((p) => p.id)).toEqual(["ana", "bea"]);
    expect(solverCandidates(people, "ESTIMACION_MANUAL", "n1")).toHaveLength(2);
  });
});

describe("unstaffedReason", () => {
  it("con alguien disponible, nada", () => {
    expect(reason("ENS", (id) => id === "bea")).toBeNull();
  });

  it("nadie de la nave tiene la especialidad (la otra nave no cuenta)", () => {
    expect(reason("TRANSPORTE", () => true)).toBe(
      "sin asignar: nadie de la nave tiene la especialidad «TRANSPORTE»",
    );
  });

  it("el único que la tiene está ausente o sin hueco", () => {
    expect(reason("CNC", (id) => id !== "ana")).toBe(
      "sin asignar: nadie con «CNC» puede esta semana (ANA: ausente o sin hueco)",
    );
  });

  it("de dos a la vez solo puede uno", () => {
    expect(reason("ENS", (id) => id === "ana", 2)).toBe(
      "sin asignar: hacen falta 2 operarios a la vez con «ENS» y esta semana solo puede ANA (BEA: ausente o sin hueco)",
    );
    expect(reason("ENS", () => true, 2)).toBeNull();
  });
});
