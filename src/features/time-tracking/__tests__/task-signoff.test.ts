import { describe, expect, it } from "vitest";
import { resolveCompletion } from "../task-signoff";
import { isPendingFor, requiredSignerIds } from "../current-assignees";

const base = { requiredIds: ["ana", "luis"], signedIds: [] as string[] };

describe("resolveCompletion", () => {
  it("tarea normal: basta con uno, la cierra el responsable o el apoyo", () => {
    expect(resolveCompletion({ ...base, signoffAll: false, personId: "ana" })).toBe("close");
    expect(resolveCompletion({ ...base, signoffAll: false, personId: "luis" })).toBe("close");
  });

  it("firman todos: la primera firma no cierra, la segunda sí (da igual quién empiece)", () => {
    expect(resolveCompletion({ ...base, signoffAll: true, personId: "luis" })).toBe("signoff");
    expect(resolveCompletion({ ...base, signoffAll: true, personId: "ana", signedIds: ["luis"] })).toBe("close");
  });

  it("firman todos: quien ya firmó no cuenta dos veces", () => {
    expect(resolveCompletion({ ...base, signoffAll: true, personId: "ana", signedIds: ["ana"] })).toBe("signoff");
  });

  it("firman todos pero la OT tiene un solo operario o ninguno: se cierra como siempre", () => {
    expect(resolveCompletion({ signoffAll: true, requiredIds: ["ana"], personId: "ana", signedIds: [] })).toBe("close");
    expect(resolveCompletion({ signoffAll: true, requiredIds: [], personId: "ana", signedIds: [] })).toBe("close");
  });

  it("tarea normal sin operarios elegidos: se cierra como siempre", () => {
    expect(resolveCompletion({ signoffAll: false, requiredIds: [], personId: "ana", signedIds: [] })).toBe("close");
  });

  it("quien no es operario de la OT (admin, sin ficha) la cierra", () => {
    expect(resolveCompletion({ ...base, signoffAll: true, personId: "admin" })).toBe("close");
    expect(resolveCompletion({ ...base, signoffAll: false, personId: null })).toBe("close");
  });

  it("firman todos con personas del planning (sin operarios elegidos en la OT): firman las dos planificadas", () => {
    const planned = { signoffAll: true, requiredIds: ["ana", "luis"] };
    expect(resolveCompletion({ ...planned, personId: "ana", signedIds: [] })).toBe("signoff");
    expect(resolveCompletion({ ...planned, personId: "luis", signedIds: ["ana"] })).toBe("close");
  });

  it("firman todos con una sola persona planificada, o quien completa no está asignado: se cierra", () => {
    expect(resolveCompletion({ signoffAll: true, requiredIds: ["ana"], personId: "ana", signedIds: [] })).toBe("close");
    expect(resolveCompletion({ signoffAll: true, requiredIds: ["ana", "luis"], personId: "otro", signedIds: [] })).toBe("close");
  });

  it("firman todos: quien la tuvo y ya no está exigido firma, y solo cierra si ya firmaron los demás", () => {
    const p = { signoffAll: true, requiredIds: ["luis", "eva"], formerIds: ["ana", "luis"], personId: "ana" };
    expect(resolveCompletion({ ...p, signedIds: [] })).toBe("signoff");
    expect(resolveCompletion({ ...p, signedIds: ["luis"] })).toBe("signoff");
    expect(resolveCompletion({ ...p, signedIds: ["luis", "eva"] })).toBe("close");
    // Con un solo exigido tampoco se lo salta.
    expect(resolveCompletion({ ...p, requiredIds: ["luis"], signedIds: [] })).toBe("signoff");
  });

  it("firman todos: las firmas de quien ya no está exigido no bloquean", () => {
    const p = { signoffAll: true, requiredIds: ["luis", "eva"], formerIds: ["ana", "luis"] };
    expect(resolveCompletion({ ...p, personId: "eva", signedIds: ["ana", "luis"] })).toBe("close");
    expect(resolveCompletion({ ...p, personId: "eva", signedIds: ["ana"] })).toBe("signoff");
  });

  it("firman todos: quien ya firmó la cierra si ya han firmado todos los exigidos", () => {
    expect(resolveCompletion({ ...base, signoffAll: true, personId: "ana", signedIds: ["ana", "luis"] })).toBe("close");
    expect(resolveCompletion({ signoffAll: true, requiredIds: ["ana"], personId: "ana", signedIds: ["ana"] })).toBe("close");
  });
});

describe("requiredSignerIds e isPendingFor (cola y firma)", () => {
  const today = new Date("2026-12-01T00:00:00.000Z");
  const person = (id: string, isActive = true) => ({ personId: id, person: { isActive } });
  const row = (id: string, date: string, week: string, isActive = true) => ({
    ...person(id, isActive),
    date: new Date(`${date}T00:00:00.000Z`),
    planning: { weekStart: new Date(`${week}T00:00:00.000Z`) },
  });

  it("junta elegidos de la OT y asignados actuales, sin duplicar ni contar los de antes", () => {
    const rows = [
      row("vieja", "2026-11-24", "2026-11-23"),
      row("luis", "2026-12-02", "2026-11-30"),
      row("eva", "2026-12-02", "2026-11-30"),
    ];
    expect([...requiredSignerIds(rows, [person("ana"), person("luis")], today)].sort()).toEqual(["ana", "eva", "luis"]);
    expect([...requiredSignerIds([], [], today)]).toEqual([]);
  });

  it("no exige a personas dadas de baja, ni planificadas ni elegidas", () => {
    const rows = [row("luis", "2026-12-02", "2026-11-30", false), row("eva", "2026-12-02", "2026-11-30")];
    expect([...requiredSignerIds(rows, [person("ana", false)], today)]).toEqual(["eva"]);
  });

  it("la ve quien falta por firmar; si no falta nadie, cualquiera de los exigidos", () => {
    const required = new Set(["ana", "luis"]);
    expect(isPendingFor("ana", required, [])).toBe(true);
    expect(isPendingFor("ana", required, ["ana"])).toBe(false);
    expect(isPendingFor("luis", required, ["ana"])).toBe(true);
    expect(isPendingFor("ana", required, ["ana", "luis"])).toBe(true);
    expect(isPendingFor("otro", required, ["ana", "luis"])).toBe(false);
  });
});
