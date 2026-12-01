// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { completeTask, createManualEntriesFromRanges, recordAndCompleteGroupedOtTasks } from "@/features/time-tracking/actions";
import { toast } from "sonner";
import { TaskQueuePanel, type OpenTimerInfo, type WorkerQueueTask } from "./task-queue-panel";

vi.mock("@/features/time-tracking/actions", () => ({
  completeTask: vi.fn(),
  recordAndCompleteGroupedOtTasks: vi.fn(async () => ({ ok: true, data: { signedOnly: 0 } })),
  startTimer: vi.fn(),
  stopTimer: vi.fn(),
  createManualEntriesFromRanges: vi.fn(async () => ({ ok: true, data: { signedOnly: false } })),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function task(id: string, projectId: string, lampName: string): WorkerQueueTask {
  return {
    id,
    projectId,
    projectName: `Proyecto ${projectId}`,
    lampId: `lamp-${id}`,
    lampName,
    elementLabel: `Elemento ${id}`,
    measureLabel: "1 uds",
    process: "CNC",
    order: 0,
    estimatedHours: 1,
    workOrderEstimatedHours: null,
    workOrderDoneHours: null,
    workOrderPendingHours: null,
    workOrderElementsDone: null,
    workOrderElementsTotal: null,
    plannedRanges: [],
    plannedDateRanges: [],
    isSubstitute: false,
    isOverdue: false,
    blockedReason: null,
    workOrderId: null,
    groupKey: null,
    groupPendingCount: 1,
    workOrderNumber: null,
    workOrderStatus: null,
  };
}

// Lo mismo que arma page.tsx a partir de la cola.
function panel(queue: WorkerQueueTask[], openTimer: OpenTimerInfo | null = null) {
  const projects = [...new Set(queue.map((t) => t.projectId))].map((projectId) => {
    const tasks = queue.filter((t) => t.projectId === projectId);
    return {
      id: projectId,
      name: tasks[0].projectName,
      lamps: tasks.map((t) => ({ id: t.lampId, name: t.lampName })),
      tasks: tasks.map((t) => ({
        id: t.id,
        process: t.process,
        lampId: t.lampId,
        workOrderId: null,
        groupKey: null,
        groupPendingCount: 1,
        elementLabel: t.elementLabel,
        measureLabel: t.measureLabel,
      })),
    };
  });
  return (
    <TaskQueuePanel
      nextTask={queue[0] ?? null}
      queue={queue}
      projects={projects}
      manualBreakSchedule={null}
      openTimer={openTimer}
    />
  );
}

function formSelects() {
  return [...document.querySelectorAll("[data-slot=select-value]")].map((el) => el.textContent);
}

async function clickQueueTask(lampName: string) {
  const row = screen
    .getAllByRole("button")
    .find((b) => b.textContent?.includes(lampName) && b.textContent.startsWith("Tarea"));
  await act(async () => fireEvent.click(row!));
}

async function submitManualForm() {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Registrar" })));
}

describe("TaskQueuePanel: tareas retrasadas", () => {
  afterEach(cleanup);

  it("se identifican como retrasadas, con su fecha, y no se mezclan con las de esta semana de la misma OT", () => {
    const ot = { workOrderId: "ot-1", groupPendingCount: 3 };
    const late = { ...ot, isOverdue: true, plannedRanges: ["lun 23/11/2026 08:00–10:00"] };
    render(
      panel([
        { ...task("a", "p", "Panel A"), ...late },
        { ...task("b", "p", "Panel B"), ...late },
        { ...task("c", "p", "Panel C"), ...ot, plannedRanges: ["mar 08:00–10:00"] },
      ]),
    );
    const rows = [...document.querySelectorAll("li")].map((li) => li.textContent ?? "");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Panel A");
    expect(rows[0]).toContain("2 tareas iguales en la OT");
    expect(rows[0]).toContain("Retrasada");
    expect(rows[0]).toContain("lun 23/11/2026 08:00–10:00");
    expect(rows[1]).toContain("Panel C");
    expect(rows[1]).not.toContain("Retrasada");
    // También en la tarjeta de la tarea activa, que es la primera retrasada.
    expect(screen.getAllByText("· Retrasada")).toHaveLength(2);
  });

  it("en el móvil la tarjeta activa enseña la fecha si es retrasada (y solo entonces)", () => {
    const late = { ...task("a", "p", "Panel A"), isOverdue: true, plannedRanges: ["lun 23/11/2026 08:00–10:00"] };
    const onTime = { ...task("b", "p", "Panel B"), plannedRanges: ["mar 08:00–10:00"] };
    const view = render(panel([late]));
    expect(screen.getByText(/^Horario planificado: lun 23/).className).not.toContain("hidden");
    view.rerender(panel([onTime]));
    expect(screen.getByText(/^Horario planificado: mar/).className).toContain("hidden");
  });

  it("la lista no se corta con un scroll interno que esconda lo de hoy", () => {
    render(panel(Array.from({ length: 8 }, (_, i) => task(`t${i}`, "p", `Panel ${i}`))));
    expect(document.querySelectorAll("li")).toHaveLength(8);
    expect(document.querySelector("ul")!.className).not.toMatch(/max-h|overflow/);
  });
});

describe("TaskQueuePanel: «Completar 1» con el timer en marcha", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it.each([["OT de una sola tarea", "ot-1"], ["tarea sin OT", null]])(
    "%s: para el timer y completa guardando las horas",
    async (_name, workOrderId) => {
      const t = { ...task("a", "p", "Panel A"), workOrderId };
      render(panel([t], { id: "timer-1", startedAt: new Date().toISOString(), taskId: "a", projectName: "p" }));
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Completar 1" })));
      expect(recordAndCompleteGroupedOtTasks).toHaveBeenCalledWith({
        mode: "timer",
        taskId: "a",
        timerEntryId: "timer-1",
        quantity: 1,
      });
      expect(completeTask).not.toHaveBeenCalled();
    },
  );
});

describe("TaskQueuePanel: registro manual con la cola cambiando", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it("mantiene lámpara y tarea de la tarea activa al completar tareas de otros proyectos", async () => {
    // Fallo de John (11/11/2026): con el formulario abierto, al cambiar de tarea y completar la única tarea de un
    // proyecto, lámpara y tarea se vaciaban y Registrar decía «Selecciona tarea» sin dejar elegirla.
    const a = task("a", "splau", "Panel tela fachada");
    const b = task("b", "mn4", "Tela fachada principal");
    const c = task("c", "splau", "Hair espejo caja");
    const d = task("d", "baricentro", "Panel espumado frontal");

    const view = render(panel([a, b, c, d]));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Registro manual/ })));
    await clickQueueTask("Tela fachada principal");
    expect(formSelects()).toEqual([
      "Proyecto mn4",
      "Tela fachada principal",
      "CNC · Elemento b · 1 uds",
    ]);

    // b completada: sale de la cola (y su proyecto con ella) y la activa vuelve a ser a.
    await act(async () => view.rerender(panel([a, c, d])));
    // a completada: la activa es c, del mismo proyecto.
    await act(async () => view.rerender(panel([c, d])));
    // c completada: la activa salta a otro proyecto.
    await act(async () => view.rerender(panel([d])));

    expect(formSelects()).toEqual([
      "Proyecto baricentro",
      "Panel espumado frontal",
      "CNC · Elemento d · 1 uds",
    ]);
    await submitManualForm();
    expect(toast.error).not.toHaveBeenCalled();
    expect(createManualEntriesFromRanges).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "baricentro", taskId: "d" }),
    );
  });
});
