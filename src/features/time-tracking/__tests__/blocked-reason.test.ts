import { describe, expect, it } from "vitest";
import { taskBlockedReason } from "../blocked-reason";

const now = new Date("2026-12-01T10:00:00.000Z");
const base = {
  processLabels: { CNC: "CNC", LIJADO: "Lijado", EMBALAJE: "Embalaje" },
  waitHoursByProcess: new Map<string, number>(),
  lastEndedByTask: new Map<string, Date>(),
  now,
};

function task(id: string, lampElementId: string | null, order: number, process: string, isCompleted = false) {
  return { id, lampId: "lamp", lampElementId, order, process, isCompleted, signoffAll: false, signoffCount: 0 };
}

describe("taskBlockedReason (misma regla que el servidor: por elemento)", () => {
  it("la unidad 2 no se bloquea por lo pendiente de la unidad 1", () => {
    const chain = [
      task("u1-cnc", "u1", 0, "CNC"),
      task("u1-emb", "u1", 1, "EMBALAJE"),
      task("u2-cnc", "u2", 2, "CNC", true),
      task("u2-lij", "u2", 3, "LIJADO"),
    ];
    expect(taskBlockedReason(chain[3]!, chain, base)).toBeNull();
    expect(taskBlockedReason(chain[1]!, chain, base)).toBe("Bloqueada: aún no se ha completado CNC.");
  });

  it("bloquea cualquier proceso anterior pendiente del elemento, no solo el inmediato", () => {
    const chain = [task("a", "u1", 0, "CNC"), task("b", "u1", 1, "LIJADO", true), task("c", "u1", 2, "EMBALAJE")];
    expect(taskBlockedReason(chain[2]!, chain, base)).toBe("Bloqueada: aún no se ha completado CNC.");
  });

  it("nombra el pendiente más cercano y avisa si solo falta otra firma", () => {
    const chain = [
      task("a", "u1", 0, "CNC"),
      { ...task("b", "u1", 1, "LIJADO"), signoffAll: true, signoffCount: 1 },
      task("c", "u1", 2, "EMBALAJE"),
    ];
    expect(taskBlockedReason(chain[2]!, chain, base)).toBe(
      "Bloqueada: Lijado está pendiente de que la termine otro operario.",
    );
  });

  it("sin elemento, la cadena es la de la lámpara sin elemento", () => {
    const chain = [task("a", null, 0, "CNC"), task("b", null, 1, "LIJADO"), task("x", "u1", 0, "CNC")];
    expect(taskBlockedReason(chain[1]!, chain, base)).toContain("CNC");
    expect(taskBlockedReason(chain[2]!, chain, base)).toBeNull();
  });

  it("el secado cuenta solo el proceso anterior del mismo elemento", () => {
    const chain = [
      task("u1-cnc", "u1", 0, "CNC", true),
      task("u1-lij", "u1", 1, "LIJADO"),
      task("u2-cnc", "u2", 2, "CNC", true),
      task("u2-lij", "u2", 3, "LIJADO"),
    ];
    const drying = {
      ...base,
      waitHoursByProcess: new Map([["CNC", 4]]),
      lastEndedByTask: new Map([["u1-cnc", new Date("2026-12-01T08:00:00.000Z")]]),
    };
    expect(taskBlockedReason(chain[1]!, chain, drying)).toContain("En espera por secado");
    expect(taskBlockedReason(chain[3]!, chain, drying)).toBeNull();
  });
});
