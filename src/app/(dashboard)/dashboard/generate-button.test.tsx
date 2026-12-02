// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { startPlanningJobAction } from "@/features/planning/actions";
import { formatPublishedWeek, GenerateButton } from "./generate-button";

vi.mock("@/features/planning/actions", () => ({
  startPlanningJobAction: vi.fn(),
  publishPlanningAction: vi.fn(),
  undoPlanningAction: vi.fn(),
}));
const trackJob = vi.fn();
vi.mock("@/features/planning/use-planning-job-polling", () => ({
  usePlanningJob: () => ({
    isGenerating: false,
    progressLabel: null,
    trackJob,
    planningWarnings: [],
    unscheduledHours: 0,
    warningsOpen: false,
    setWarningsOpen: vi.fn(),
  }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const start = vi.mocked(startPlanningJobAction);

const S50 = { weekStart: "2026-12-07", year: 2026, week: 50 };
const S51 = { weekStart: "2026-12-14", year: 2026, week: 51 };

function renderButton() {
  render(
    <GenerateButton
      weekStart="2026-11-30"
      hasPlanning
      anyDraft={false}
      canUndo={false}
      hasFuturePlannings={false}
      futurePlanningWeeks={[]}
      hasPublishedFuture
      hasRegistros={false}
      isPublished={false}
      role="ADMIN"
      activeProjects={[]}
    />,
  );
}

const lastInput = () => start.mock.calls.at(-1)![0];

describe("formatPublishedWeek", () => {
  it("da número de semana y de lunes a viernes en dd/mm", () => {
    expect(formatPublishedWeek(S50)).toBe("S50 (07/12–11/12)");
  });

  it("cruza de mes y de año", () => {
    expect(formatPublishedWeek({ weekStart: "2026-12-28", year: 2026, week: 53 })).toBe(
      "S53 (28/12–01/01)",
    );
  });
});

describe("GenerateButton con semanas posteriores publicadas", () => {
  beforeEach(() => {
    start.mockReset();
    trackJob.mockReset();
    vi.mocked(toast.info).mockReset();
    vi.mocked(toast.error).mockReset();
  });
  afterEach(cleanup);

  it("pide confirmación y al recalcular repite con confirmPublishedWeeks", async () => {
    start
      .mockResolvedValueOnce({ ok: true, data: { jobId: null, publishedWeeks: [S50] } })
      .mockResolvedValueOnce({ ok: true, data: { jobId: "job-1", publishedWeeks: [] } });
    renderButton();

    fireEvent.click(screen.getByRole("button", { name: /Regenerar/ }));

    expect(await screen.findByText("Hay semanas publicadas después")).toBeTruthy();
    expect(
      screen.getByText(
        "S50 (07/12–11/12) volverá a borrador y se recalculará. Tendrás que publicarla otra vez. Lo ya fichado no se toca.",
      ),
    ).toBeTruthy();
    expect(lastInput().confirmPublishedWeeks).toBeUndefined();
    expect(toast.error).not.toHaveBeenCalled();
    expect(trackJob).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Recalcular" }));

    await waitFor(() => expect(trackJob).toHaveBeenCalledWith("job-1"));
    expect(start).toHaveBeenCalledTimes(2);
    expect(lastInput()).toMatchObject({
      weekStart: "2026-11-30",
      horizonMode: { kind: "ALL_PROJECTS" },
      confirmPublishedWeeks: ["2026-12-07"],
    });
    await waitFor(() => expect(screen.queryByText("Hay semanas publicadas después")).toBeNull());
  });

  it("cancelar cierra sin volver a llamar", async () => {
    start.mockResolvedValueOnce({ ok: true, data: { jobId: null, publishedWeeks: [S50] } });
    renderButton();

    fireEvent.click(screen.getByRole("button", { name: /Regenerar/ }));
    await screen.findByText("Hay semanas publicadas después");
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));

    await waitFor(() => expect(screen.queryByText("Hay semanas publicadas después")).toBeNull());
    expect(start).toHaveBeenCalledTimes(1);
    expect(trackJob).not.toHaveBeenCalled();
  });

  it("abre con el foco en Recalcular y Escape cancela", async () => {
    start.mockResolvedValueOnce({ ok: true, data: { jobId: null, publishedWeeks: [S50] } });
    renderButton();

    fireEvent.click(screen.getByRole("button", { name: /Regenerar/ }));
    await screen.findByText("Hay semanas publicadas después");
    const confirm = screen.getByRole("button", { name: "Recalcular" });
    await waitFor(() => expect(document.activeElement).toBe(confirm));

    fireEvent.keyDown(confirm, { key: "Escape" });

    await waitFor(() => expect(screen.queryByText("Hay semanas publicadas después")).toBeNull());
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("si al confirmar llega otra lista, la enseña y vuelve a pedir con la nueva", async () => {
    start
      .mockResolvedValueOnce({ ok: true, data: { jobId: null, publishedWeeks: [S50] } })
      .mockResolvedValueOnce({ ok: true, data: { jobId: null, publishedWeeks: [S50, S51] } })
      .mockResolvedValueOnce({ ok: true, data: { jobId: "job-2", publishedWeeks: [] } });
    renderButton();

    fireEvent.click(screen.getByRole("button", { name: /Regenerar/ }));
    await screen.findByText("Hay semanas publicadas después");
    fireEvent.click(screen.getByRole("button", { name: "Recalcular" }));

    expect(await screen.findByText("S51 (14/12–18/12)")).toBeTruthy();
    expect(screen.getByText("S50 (07/12–11/12)")).toBeTruthy();
    expect(toast.info).toHaveBeenCalledWith(
      "Se ha publicado otra semana mientras tanto. Revisa la lista.",
    );
    expect(trackJob).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Recalcular" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Recalcular" }));

    await waitFor(() => expect(trackJob).toHaveBeenCalledWith("job-2"));
    expect(lastInput().confirmPublishedWeeks).toEqual(["2026-12-07", "2026-12-14"]);
  });
});
