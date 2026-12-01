import { describe, expect, it } from "vitest";
import {
  summarizeAllActiveProjects,
  summarizeUnassignedProjects,
  type getActiveProjectsWithLoad,
} from "@/features/planning/queries";

type ProjectWithLoad = Awaited<ReturnType<typeof getActiveProjectsWithLoad>>[number];

const projects = [
  {
    id: "p1",
    code: "TEST",
    name: "Test",
    deliveryDate: null,
    planningPreset: "EQUILIBRADO" as const,
    planningCostPriority: 50,
    planningStability: 50,
    planningDeadlineBoost: 50,
    tasks: [
      {
        id: "t1",
        process: "CNC",
        estimatedHours: 10,
        doneHours: 0,
        pendingHours: 10,
        isCompleted: false,
      },
      {
        id: "t2",
        process: "ENSAMBLAJE",
        estimatedHours: 15,
        doneHours: 0,
        pendingHours: 15,
        isCompleted: false,
      },
    ],
  },
] as ProjectWithLoad[];

// Solo cuenta lo que el planning cubre de hoy en adelante.
const today = new Date("2026-06-01T00:00:00.000Z");
const covered = (prior: Map<string, number>, week: Map<string, number> = new Map()) => ({
  prior,
  week,
  total: new Map([...prior, ...week]),
});

describe("project week summary with prior draft planning", () => {
  it("shows 100% base progress in week 2 when week 1 draft covered all hours", () => {
    const priorByTask = new Map([
      ["t1", 10],
      ["t2", 15],
    ]);
    const priorEnd = new Map([
      ["p1", new Date("2026-06-04T00:00:00.000Z")],
    ]);

    const rows = summarizeAllActiveProjects(projects, null, {
      coverage: covered(priorByTask),
      priorPlannedEndByProject: priorEnd,
      today,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.progressPct).toBe(100);
    expect(rows[0]!.expectedProgressPct).toBe(100);
    expect(rows[0]!.pendingHours).toBe(0);
    expect(rows[0]!.expectedCompletion?.toISOString().slice(0, 10)).toBe(
      "2026-06-04",
    );
  });

  it("excludes fully planned projects from unassigned tab in following week", () => {
    const priorByTask = new Map([
      ["t1", 10],
      ["t2", 15],
    ]);

    const unassigned = summarizeUnassignedProjects(
      projects,
      null,
      { coverage: covered(priorByTask), today },
    );

    expect(unassigned).toHaveLength(0);
  });

  it("starts week 2 from prior completion and adds this week assignments", () => {
    const priorByTask = new Map([["t1", 10]]);

    const planning = {
      assignments: [
        {
          taskId: "t2",
          hours: 5,
          date: new Date("2026-06-09T00:00:00.000Z"),
          task: { projectId: "p1" },
        },
      ],
    } as never;

    const rows = summarizeAllActiveProjects(projects, planning, {
      coverage: covered(priorByTask, new Map([["t2", 5]])),
      today,
    });

    expect(rows[0]!.progressPct).toBe(40);
    expect(rows[0]!.expectedProgressPct).toBe(60);
    expect(rows[0]!.assignedThisWeek).toBe(5);
    expect(rows[0]!.pendingHours).toBe(10);
  });
});

describe("what is overdue and not done is pending again", () => {
  const late = new Date("2026-06-10T00:00:00.000Z");
  const priorByTask = new Map([
    ["t1", 10],
    ["t2", 15],
  ]);
  const withDelivery = [{ ...projects[0]!, deliveryDate: new Date("2026-06-12T00:00:00.000Z") }] as ProjectWithLoad[];
  const pastPlanning = {
    assignments: [
      { taskId: "t2", hours: 15, date: new Date("2026-06-09T00:00:00.000Z"), task: { projectId: "p1" } },
    ],
  } as never;

  it("does not count as planned progress, has no estimated end and a past plan does not lower the risk", () => {
    const summarize = (coverage: ReturnType<typeof covered>, at: Date) =>
      summarizeAllActiveProjects(withDelivery, pastPlanning, {
        coverage,
        priorPlannedEndByProject: new Map([["p1", new Date("2026-06-04T00:00:00.000Z")]]),
        today: at,
      })[0]!;
    const overdue = summarize(covered(new Map()), late);
    expect(overdue).toMatchObject({
      pendingHours: 25,
      weekScopeHours: 25,
      assignedThisWeek: 15,
      progressPct: 0,
      expectedProgressPct: 0,
      priorPlannedProgressPct: 0,
      weekPlannedProgressPct: 0,
      expectedCompletion: null,
      risk: "RIESGO",
    });
    // Con el plan aún por delante manda su fecha de fin.
    const ahead = summarize(covered(new Map([["t1", 10]]), new Map([["t2", 15]])), today);
    expect(ahead).toMatchObject({ pendingHours: 0, progressPct: 40, expectedProgressPct: 100, risk: "ATENCION" });
    expect(ahead.expectedCompletion?.toISOString().slice(0, 10)).toBe("2026-06-09");
  });

  it("lo planificado de más en una tarea no tapa lo que falta en otra", () => {
    const [row] = summarizeAllActiveProjects(projects, null, {
      coverage: covered(new Map([["t1", 25]])),
      today,
    });
    expect(row).toMatchObject({ pendingHours: 15, progressPct: 40 });
  });

  it("is no longer hidden from the unassigned tab, even if it had rows this week that have already passed", () => {
    const options = { coverage: covered(new Map()), today: late };
    for (const planning of [null, pastPlanning]) {
      const [row] = summarizeUnassignedProjects(projects, planning, options);
      expect(row).toMatchObject({ pendingHours: 25, weekScopeHours: 25, progressPct: 0 });
      expect(row?.pendingProcesses).toEqual(["CNC", "ENSAMBLAJE"]);
    }
    // Con algo aún por hacer esta semana sigue sin salir.
    expect(
      summarizeUnassignedProjects(projects, pastPlanning, { ...options, today }),
    ).toEqual([]);
  });
});

describe("approved tasks only in resumen summaries", () => {
  it("counts only approved tasks when query filtered out unapproved lamps", () => {
    const partialApprovalProjects = [
      {
        id: "p1",
        code: "PARTIAL",
        name: "Partial",
        deliveryDate: null,
        planningPreset: "EQUILIBRADO" as const,
        planningCostPriority: 50,
        planningStability: 50,
        planningDeadlineBoost: 50,
        tasks: [
          {
            id: "t1",
            lampId: "l-approved",
            process: "CNC",
            estimatedHours: 10,
            doneHours: 0,
            pendingHours: 10,
            isCompleted: false,
          },
        ],
      },
    ] as ProjectWithLoad[];

    const rows = summarizeAllActiveProjects(
      partialApprovalProjects,
      null,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.estimatedHours).toBe(10);
    expect(rows[0]!.pendingHours).toBe(10);
  });

  it("excludes projects with no approved tasks from summary", () => {
    const noApprovedTasks = [
      {
        id: "p2",
        code: "NONE",
        name: "No approved",
        deliveryDate: null,
        isInWarehouse: false,
        planningPreset: "EQUILIBRADO" as const,
        planningCostPriority: 50,
        planningStability: 50,
        planningDeadlineBoost: 50,
        tasks: [],
      },
    ] as unknown as ProjectWithLoad[];

    const rows = summarizeAllActiveProjects(noApprovedTasks, null);

    expect(rows).toHaveLength(0);
  });
});

describe("completed tasks without time entries", () => {
  it("counts completed task hours in progress segments", () => {
    const mixedProjects = [
      {
        id: "p1",
        code: "DONE",
        name: "Done mix",
        deliveryDate: null,
        planningPreset: "EQUILIBRADO" as const,
        planningCostPriority: 50,
        planningStability: 50,
        planningDeadlineBoost: 50,
        tasks: [
          {
            id: "t1",
            process: "CNC",
            estimatedHours: 60,
            doneHours: 60,
            pendingHours: 0,
            isCompleted: true,
          },
          {
            id: "t2",
            process: "ENSAMBLAJE",
            estimatedHours: 40,
            doneHours: 0,
            pendingHours: 40,
            isCompleted: false,
          },
        ],
      },
    ] as ProjectWithLoad[];

    const planning = {
      assignments: [
        {
          taskId: "t2",
          hours: 16,
          date: new Date("2026-06-09T00:00:00.000Z"),
          task: { projectId: "p1" },
        },
      ],
    } as never;

    const rows = summarizeAllActiveProjects(mixedProjects, planning, {
      coverage: covered(new Map(), new Map([["t2", 16]])),
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.doneProgressPct).toBe(60);
    expect(rows[0]!.weekPlannedProgressPct).toBe(16);
    expect(rows[0]!.progressPct).toBe(60);
    expect(rows[0]!.expectedProgressPct).toBe(76);
  });
});
