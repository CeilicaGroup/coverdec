"use client";

import { handleActionResult, reportMutationError } from "@/lib/mutation-error";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { Loader2, Sparkles, CheckCircle2, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "sonner";
import {
  publishPlanningAction,
  undoPlanningAction,
  startPlanningJobAction,
  type PublishedWeekToReplan,
} from "@/features/planning/actions";
import {
  HORIZON_MODE_OPTIONS,
  type HorizonModeKind,
  type PlanningHorizonMode,
} from "@/features/planning/planning-horizon-schema";
import {
  defaultPlanFromDateIso,
  planFromHelpText,
  weekWorkdayIsoRange,
} from "@/features/planning/plan-from";
import { formatWeekRange } from "@/lib/week";
import type { Role } from "@/generated/prisma";
import { canManagePlanning } from "@/features/planning/planning-visibility";
import { usePlanningJob } from "@/features/planning/use-planning-job-polling";

export interface GenerateButtonProject {
  id: string;
  name: string;
  pendingHours: number;
}

/** «S50 (07/12–11/12)»: número de semana y de lunes a viernes, en dd/mm. */
export function formatPublishedWeek(w: PublishedWeekToReplan): string {
  const monday = new Date(`${w.weekStart}T00:00:00.000Z`);
  const friday = new Date(monday.getTime() + 4 * 86_400_000);
  const ddmm = (d: Date) =>
    `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  return `S${w.week} (${ddmm(monday)}–${ddmm(friday)})`;
}

function buildHorizonMode(
  kind: HorizonModeKind,
  projectId: string,
  untilIso: string,
): PlanningHorizonMode {
  switch (kind) {
    case "WEEK":
      return { kind: "WEEK" };
    case "MONTH":
      return { kind: "MONTH" };
    case "ALL_PROJECTS":
      return { kind: "ALL_PROJECTS" };
    case "PROJECT":
      return { kind: "PROJECT", projectId };
    case "UNTIL_DATE":
      return { kind: "UNTIL_DATE", untilIso };
  }
}

export function GenerateButton({
  weekStart,
  hasPlanning,
  anyDraft,
  canUndo,
  hasFuturePlannings,
  futurePlanningWeeks,
  hasPublishedFuture,
  hasRegistros,
  isPublished,
  role,
  activeProjects,
  disabled = false,
  disabledReason,
  horizonDays = 5,
}: {
  weekStart: string;
  hasPlanning: boolean;
  anyDraft: boolean;
  canUndo: boolean;
  hasFuturePlannings: boolean;
  futurePlanningWeeks: string[];
  hasPublishedFuture: boolean;
  hasRegistros: boolean;
  isPublished: boolean;
  role: Role;
  activeProjects: GenerateButtonProject[];
  disabled?: boolean;
  disabledReason?: string;
  /** 6 si el sábado de esta semana está habilitado. */
  horizonDays?: 5 | 6;
}) {
  const {
    isGenerating,
    progressLabel,
    trackJob,
    planningWarnings,
    unscheduledHours,
    warningsOpen,
    setWarningsOpen,
  } = usePlanningJob();
  const [pending, startTransition] = useTransition();
  const [undoing, startUndoTransition] = useTransition();
  const [publishing, setPublishing] = useState(false);
  const [undoDialogOpen, setUndoDialogOpen] = useState(false);
  /** Semanas publicadas posteriores que hay que confirmar antes de regenerar. */
  const [publishedToConfirm, setPublishedToConfirm] = useState<PublishedWeekToReplan[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const [includeFutureWeeks, setIncludeFutureWeeks] = useState(true);
  const [horizonKind, setHorizonKind] = useState<HorizonModeKind>("ALL_PROJECTS");
  const [projectId, setProjectId] = useState("");
  const [untilIso, setUntilIso] = useState("");
  const workWeek = useMemo(
    () => weekWorkdayIsoRange(weekStart, horizonDays),
    [weekStart, horizonDays],
  );
  const [planFromDate, setPlanFromDate] = useState(() =>
    defaultPlanFromDateIso(weekStart, new Date(), horizonDays),
  );

  const isBusy = isGenerating || pending;

  useEffect(() => {
    setPlanFromDate(defaultPlanFromDateIso(weekStart, new Date(), horizonDays));
  }, [weekStart, horizonDays]);

  const projectsWithPending = useMemo(
    () => activeProjects.filter((p) => p.pendingHours > 0.25),
    [activeProjects],
  );

  const selectedProjectId =
    projectId || projectsWithPending[0]?.id || "";

  const horizonMode = buildHorizonMode(
    horizonKind,
    selectedProjectId,
    untilIso || weekStart,
  );

  if (!canManagePlanning(role)) return null;

  const onHorizonKindChange = (value: string | null) => {
    if (!value) return;
    setHorizonKind(value as HorizonModeKind);
  };

  const onGenerate = () => {
    if (horizonKind === "PROJECT" && !selectedProjectId) {
      toast.error("Selecciona un proyecto con horas pendientes");
      return;
    }
    if (horizonKind === "UNTIL_DATE" && !untilIso) {
      toast.error("Indica la fecha límite");
      return;
    }

    startJob();
  };

  /**
   * Sin `confirmPublishedWeeks` el servidor no rehace semanas publicadas: devuelve cuáles son y se
   * piden en el diálogo. Si al confirmar vuelve otra lista, se ha publicado otra entre medias.
   */
  const startJob = (confirmPublishedWeeks?: string[]) => {
    startTransition(async () => {
      try {
        const outcome = handleActionResult(
          "planning.startPlanningJob",
          await startPlanningJobAction({
            weekStart,
            horizonMode,
            planFromDate,
            ...(confirmPublishedWeeks ? { confirmPublishedWeeks } : {}),
          }),
        );
        if (!outcome.success) {
          toast.error(outcome.message);
          return;
        }

        if (!outcome.data.jobId) {
          if (confirmPublishedWeeks) {
            toast.info("Se ha publicado otra semana mientras tanto. Revisa la lista.");
          }
          // Dentro de la transición: el diálogo se abre con los botones ya activos (foco en Cancelar: un Enter por inercia no despublica).
          const weeks = outcome.data.publishedWeeks;
          startTransition(() => {
            setPublishedToConfirm(weeks);
            setConfirmOpen(true);
          });
          return;
        }
        startTransition(() => setConfirmOpen(false));
        trackJob(outcome.data.jobId);
        toast.info("Generación de planning iniciada");
      } catch (err) {
        toast.error(reportMutationError("Error generando planning", err));
      }
    });
  };

  const onConfirmPublished = () => {
    startJob(publishedToConfirm.map((w) => w.weekStart));
  };

  const onUndoClick = () => {
    setIncludeFutureWeeks(hasFuturePlannings);
    setUndoDialogOpen(true);
  };

  const onConfirmUndo = () => {
    startUndoTransition(async () => {
      try {
        const outcome = handleActionResult(
          "planning.undoPlanning",
          await undoPlanningAction({
            weekStart,
            includeFutureWeeks: hasFuturePlannings ? includeFutureWeeks : false,
          }),
        );
        if (!outcome.success) {
          toast.error(outcome.message);
          return;
        }
        const result = outcome.data;
        setUndoDialogOpen(false);
        toast.success(
          result.deletedCount === 1
            ? "Planning deshecho"
            : `Planning deshecho (${result.deletedCount} semanas)`,
        );
      } catch (err) {
        toast.error(reportMutationError("Error al deshacer planning", err));
      }
    });
  };

  const onPublish = async () => {
    setPublishing(true);
    try {
      const outcome = handleActionResult(
        "planning.publishPlanning",
        await publishPlanningAction({ weekStart }),
      );
      if (!outcome.success) {
        toast.error(outcome.message);
        return;
      }
      const result = outcome.data;
      toast.success(
        result.publishedCount === 1
          ? "Planning publicado"
          : `Planning publicado (${result.publishedCount} naves)`,
      );
    } catch (err) {
      toast.error(reportMutationError("Error publicando planning", err));
    }
    setPublishing(false);
  };

  const undoBlockedReason = (() => {
    if (disabled && disabledReason) return disabledReason;
    if (canUndo) return null;
    if (hasRegistros) {
      return "Hay registros de horas en esta semana o en semanas posteriores. Usa Regenerar para ajustar el plan sin perder registros.";
    }
    return "No se puede deshacer el planning de esta semana.";
  })();

  const futureWeekLabels = futurePlanningWeeks.map((iso) =>
    formatWeekRange(new Date(iso)),
  );

  const undoButton = (
    <Button
      onClick={onUndoClick}
      disabled={disabled || !canUndo || undoing || isBusy}
      variant="outline"
      className="gap-2"
      title={
        undoBlockedReason
          ? undefined
          : "Restaura horas pendientes y elimina el planning de esta semana"
      }
    >
      {undoing ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <Undo2 className="size-4" />
      )}
      Deshacer
    </Button>
  );

  const horizonLabel =
    HORIZON_MODE_OPTIONS.find((o) => o.value === horizonKind)?.label ?? "Alcance";

  return (
    <>
      <Dialog open={undoDialogOpen} onOpenChange={setUndoDialogOpen}>
        <DialogContent className="w-full max-w-md">
          <DialogHeader>
            <DialogTitle>Deshacer planning</DialogTitle>
            <DialogDescription>
              {isPublished
                ? "El planning de esta semana está publicado. Al deshacerlo se eliminará y las horas de las asignaciones volverán a quedar pendientes en las tareas."
                : "Se eliminará el planning de esta semana y las horas asignadas volverán a quedar pendientes en las tareas."}
            </DialogDescription>
          </DialogHeader>

          {hasFuturePlannings && (
            <div className="space-y-3 rounded-md border bg-muted/40 p-3">
              <p className="text-sm">
                Hay {futurePlanningWeeks.length}{" "}
                {futurePlanningWeeks.length === 1 ? "semana posterior" : "semanas posteriores"}{" "}
                con planning:
              </p>
              <ul className="list-inside list-disc text-sm text-muted-foreground">
                {futureWeekLabels.map((label) => (
                  <li key={label}>{label}</li>
                ))}
              </ul>
              <label className="flex cursor-pointer items-start gap-2 text-sm">
                <Checkbox
                  checked={includeFutureWeeks}
                  onCheckedChange={(checked) => setIncludeFutureWeeks(checked === true)}
                  className="mt-0.5"
                />
                <span>
                  Deshacer también las semanas posteriores
                  {(isPublished || hasPublishedFuture) && (
                    <span className="mt-1 block text-muted-foreground">
                      Incluye plannings publicados si los hay.
                    </span>
                  )}
                </span>
              </label>
              {!includeFutureWeeks && (
                <p className="text-xs text-muted-foreground">
                  No puedes deshacer solo esta semana mientras existan plannings posteriores.
                </p>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setUndoDialogOpen(false)}
              disabled={undoing}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={onConfirmUndo}
              disabled={undoing || (hasFuturePlannings && !includeFutureWeeks)}
              className="gap-2"
            >
              {undoing ? <Loader2 className="size-4 animate-spin" /> : null}
              {hasFuturePlannings && includeFutureWeeks
                ? `Deshacer ${futurePlanningWeeks.length + 1} semanas`
                : "Deshacer"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open && !pending) setConfirmOpen(false);
        }}
      >
        <DialogContent className="w-full max-w-md" initialFocus={cancelButtonRef}>
          <DialogHeader>
            <DialogTitle>Hay semanas publicadas después</DialogTitle>
            <DialogDescription>
              {publishedToConfirm.length === 1
                ? `${formatPublishedWeek(publishedToConfirm[0])} volverá a borrador y se recalculará. Tendrás que publicarla otra vez. Lo ya fichado no se toca.`
                : "Estas semanas volverán a borrador y se recalcularán. Tendrás que publicarlas otra vez. Lo ya fichado no se toca."}
            </DialogDescription>
          </DialogHeader>
          {publishedToConfirm.length > 1 && (
            <ul className="list-inside list-disc text-sm text-muted-foreground">
              {publishedToConfirm.map((w) => (
                <li key={w.weekStart}>{formatPublishedWeek(w)}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              ref={cancelButtonRef}
              type="button"
              variant="outline"
              className="h-11"
              onClick={() => setConfirmOpen(false)}
              disabled={pending}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              className="h-11 gap-2"
              onClick={onConfirmPublished}
              disabled={pending}
            >
              {pending ? <Loader2 className="size-4 animate-spin" /> : null}
              Recalcular
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={warningsOpen} onOpenChange={setWarningsOpen}>
        <DialogContent className="w-full max-w-lg">
          <DialogHeader>
            <DialogTitle>
              Avisos del planning
              {planningWarnings.length > 0 ? ` (${planningWarnings.length})` : ""}
            </DialogTitle>
            <DialogDescription>
              {unscheduledHours > 0
                ? `${unscheduledHours.toFixed(1)}h de trabajo pendiente no cupieron con la capacidad y restricciones actuales (especialidad, cadena de lámpara, registros ya imputados, etc.).`
                : "Restricciones detectadas al generar el plan."}
            </DialogDescription>
          </DialogHeader>
          {planningWarnings.length === 0 ? (
            <p className="text-sm text-muted-foreground">No hay avisos.</p>
          ) : (
            <ul className="max-h-[min(60vh,24rem)] list-disc space-y-2 overflow-y-auto pl-5 text-sm">
              {planningWarnings.map((warning, i) => (
                <li key={`${i}-${warning.slice(0, 40)}`} className="leading-snug">
                  {warning}
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Select value={horizonKind} onValueChange={onHorizonKindChange}>
          <SelectTrigger className="h-8 w-[200px] text-xs">
            <span className="flex-1 truncate text-left">{horizonLabel}</span>
          </SelectTrigger>
          <SelectContent>
            {HORIZON_MODE_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {horizonKind === "PROJECT" && (
          <Select
            value={selectedProjectId}
            onValueChange={(v) => v && setProjectId(v)}
          >
            <SelectTrigger className="h-8 w-[200px] text-xs">
              <span className="flex-1 truncate text-left">
                {projectsWithPending.find((p) => p.id === selectedProjectId)?.name ??
                  "Proyecto"}
              </span>
            </SelectTrigger>
            <SelectContent>
              {projectsWithPending.length === 0 ? (
                <SelectItem value="__none__" disabled>
                  Sin proyectos pendientes
                </SelectItem>
              ) : (
                projectsWithPending.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>
        )}

        {horizonKind === "UNTIL_DATE" && (
          <div className="flex items-center gap-1.5">
            <Label htmlFor="horizon-until" className="sr-only">
              Fecha límite
            </Label>
            <Input
              id="horizon-until"
              type="date"
              className="h-8 w-[150px] text-xs"
              min={weekStart.slice(0, 10)}
              value={untilIso}
              onChange={(e) => setUntilIso(e.target.value)}
            />
          </div>
        )}

        <div className="flex items-center gap-1.5">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Label
                    htmlFor="plan-from-date"
                    className="cursor-help whitespace-nowrap text-xs text-muted-foreground"
                  />
                }
              >
                Planificar desde
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-xs">
                {planFromHelpText("DATE")}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <Input
            id="plan-from-date"
            type="date"
            className="h-8 w-[150px] text-xs"
            min={workWeek.mondayIso}
            max={workWeek.lastDayIso}
            value={planFromDate}
            onChange={(e) => setPlanFromDate(e.target.value)}
            aria-label="Planificar desde"
          />
        </div>

        {disabled && disabledReason ? (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <Button onClick={onGenerate} disabled className="gap-2">
                  <Sparkles className="size-4" />
                  {hasPlanning ? "Regenerar" : "Generar planning"}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-xs text-center">
                {disabledReason}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          <Button onClick={onGenerate} disabled={isBusy} className="gap-2">
            {isBusy ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Sparkles className="size-4" />
            )}
            {progressLabel ?? (hasPlanning ? "Regenerar" : "Generar planning")}
          </Button>
        )}
        {anyDraft && (
          <Button
            onClick={onPublish}
            disabled={publishing || disabled || isBusy}
            variant="outline"
            className="gap-2"
          >
            {publishing ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <CheckCircle2 className="size-4" />
            )}
            Publicar
          </Button>
        )}
        {hasPlanning &&
          (undoBlockedReason ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      tabIndex={0}
                      className="inline-flex cursor-not-allowed rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  }
                >
                  {undoButton}
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-xs text-center">
                  {undoBlockedReason}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            undoButton
          ))}
      </div>
    </>
  );
}
