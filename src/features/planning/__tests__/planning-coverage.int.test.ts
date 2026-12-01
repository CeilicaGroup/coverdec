import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishPlanningAction } from "@/features/planning/actions";
import { loadPlanningCoverage } from "@/features/planning/planning-coverage";
import type { PlanningViewMode } from "@/features/planning/planning-visibility";
import {
  getActiveProjectsWithLoad,
  getPlanningForWeek,
  summarizeAllActiveProjects,
  summarizeUnassignedProjects,
} from "@/features/planning/queries";
import { useGreedySolver } from "@/test/integration/fake-solver";
import { buildWorld, createPlannableLamp, loginAs, unwrap, type World } from "@/test/integration/world";
import { generate, iso, NEXT, S, setClock } from "@/test/integration/replan";

let world: World;

beforeEach(async () => {
  world = await buildWorld();
  // TELA 4 m²: CNC 3 h + ENSAMBLAJE 4 h + PINTURA 1,6 h = 8,6 h.
  await createPlannableLamp(world, { surfaceM2: 4 });
  setClock(S, 6);
  // S en borrador con el CNC; S+1 en borrador con el resto.
  useGreedySolver((r) => ({ ...r, assignments: r.assignments.filter((a) => a.process === "CNC") }));
  await generate(S, { planFromDate: iso(S) });
  useGreedySolver();
  await generate(NEXT);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Lo que enseñan Resumen y Por proyecto viendo esa semana. */
async function pending(weekStart: Date, viewMode: PlanningViewMode) {
  const planning = await getPlanningForWeek({ naveScope: null, weekStart, viewMode });
  const coverage = await loadPlanningCoverage({
    naveScope: null,
    weekStart,
    viewMode,
    weekRows: planning?.assignments ?? [],
  });
  const projects = await getActiveProjectsWithLoad(null);
  const [all] = summarizeAllActiveProjects(projects, planning, { coverage });
  const [unassigned] = summarizeUnassignedProjects(projects, planning, { coverage });
  return { all: all?.pendingHours ?? 0, unassigned: unassigned?.pendingHours ?? 0 };
}

async function publish(week: Date) {
  await loginAs(world.users.admin.email);
  unwrap(await publishPlanningAction({ weekStart: iso(week) }));
}

describe("«Pend. planif.» sigue el mismo criterio de visibilidad en todas las semanas", () => {
  it("sin ver borradores no descuenta ninguno, ni el de la semana que se ve ni el de otra", async () => {
    for (const week of [S, NEXT]) {
      const hours = await pending(week, "published_only");
      expect(hours.all).toBeCloseTo(8.6);
      expect(hours.unassigned).toBeCloseTo(8.6);
    }
  });

  it("viendo borradores los descuenta todos", async () => {
    for (const week of [S, NEXT]) expect(await pending(week, "include_draft")).toEqual({ all: 0, unassigned: 0 });
  });

  it("publicada una semana, descuenta solo esa, se mire la que se mire", async () => {
    await publish(NEXT);
    expect((await pending(S, "published_only")).all).toBeCloseTo(3);
    expect((await pending(NEXT, "published_only")).all).toBeCloseTo(3);
    expect((await pending(S, "include_draft")).all).toBe(0);
  });
});
