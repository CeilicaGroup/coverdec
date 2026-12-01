import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Sparkles,
  TrendingUp,
  Users,
} from "lucide-react";
import { requireDashboardContext, requireRole } from "@/lib/context";
import { Role } from "@/generated/prisma";
import { naveScopeFromContext } from "@/lib/nave-filter";
import {
  formatWeekRange,
  getMondayOf,
  isoWeek,
  parseWeekParam,
  weekDays,
} from "@/lib/week";
import { formatHours, formatShortDate, formatShortDateTime } from "@/lib/format";
import type { ProcessCode } from "@/types/process";
import { expandHolidayRangesToIsoDays } from "@/lib/holidays";
import { sumEffectiveAbsenceHoursForPersonOnDay } from "@/features/people/absence-model";
import {
  computePersonDayCapacityHours,
  personScheduleContextFromPerson,
} from "@/features/planning/person-day-capacity";
import {
  getAbsencesForRange,
  getActiveProjectsWithLoad,
  getNavePersonnel,
  getHolidaysForRange,
  getPlanningForWeek,
  getPlanningWeekMeta,
  getPlanningWeekMetaAll,
  getWeekPlanningRegistroStatusRange,
  getPlanningDeadlineSettings,
  getPlanningWeights,
  getProcessBadgeStylesByCode,
  getCrossNavePlanningHoursForWeek,
  mergeHoursByDay,
  summarizeAllActiveProjects,
  summarizePlanning,
  summarizeUnassignedProjects,
} from "@/features/planning/queries";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PageHeader } from "../_components/page-header";
import { WeekNav } from "../_components/week-nav";
import { RiskBadge } from "@/components/risk-badge";
import { ProcessBadge, type ProcessBadgeStyle } from "@/components/process-badge";
import Link from "next/link";
import { GenerateButton } from "./generate-button";
import { SaturdayWorkButton } from "./saturday-work-button";
import { loadSaturdayWork, saturdayOf, weekHasSaturday } from "@/features/planning/saturday";
import { listActivePeopleForExecutorPicker } from "@/features/work-orders/queries";
import { PlanningWeightsPopover } from "./planning-weights-popover";
import {
  ProjectStrategyControls,
} from "./proyectos/project-strategy-controls";
import { GlobalProjectPresetControl } from "./proyectos/project-strategy-controls";
import { getPlanningUndoState } from "@/features/planning/planning-undo-state";
import {
  buildPlannedEndByProjectId,
  buildPriorPlannedHoursByProjectId,
  buildPriorPlannedHoursByTaskId,
  getPriorPlanningAssignmentsForScope,
} from "@/features/planning/prior-week-planning";
import { loadCoveredHoursByTask } from "@/features/planning/planning-coverage";
import { WeekProgressBar } from "@/components/week-progress-bar";
import { getPlanningViewModeForContext } from "@/features/planning/planning-view-mode-server";
import {
  canManagePlanning,
  resolvePlanningEmptyNotice,
  resolvePlanningStatusKpi,
} from "@/features/planning/planning-visibility";
import { PlanningEmptyNotice } from "../_components/planning-empty-notice";
import { listCatalogTimeDeviations } from "@/features/time-tracking/catalog-time-stats";
import { PlanningJobProvider } from "@/features/planning/use-planning-job-polling";
import { PlanningJobBanner } from "./planning-job-banner";

const DAY_LABELS = ["LUN", "MAR", "MIÉ", "JUE", "VIE", "SÁB"];

export default async function ResumenPage({
  searchParams,
}: {
  searchParams: Promise<{ week?: string }>;
}) {
  const ctx = await requireDashboardContext();
  requireRole(ctx, [Role.ADMIN, Role.JEFE_PRODUCCION]);
  const params = await searchParams;
  const weekStart = parseWeekParam(params.week);
  const { year, week } = isoWeek(weekStart);
  const currentWeekIso = getMondayOf(weekStart).toISOString().slice(0, 10);
  const days = weekDays(weekStart, (await weekHasSaturday(weekStart)) ? 6 : 5);
  const viewMode = await getPlanningViewModeForContext(ctx);
  const naveScope = naveScopeFromContext(ctx);

  const canManagePlanningRole = canManagePlanning(ctx.role);

  const [planning, planningMeta, weekMetaAll, people, projects, holidays, absences, planningWeights, deadlineSettings, processStyles, priorAssignments, timeDeviations] =
    await Promise.all([
    getPlanningForWeek({ naveScope, weekStart, viewMode }),
    getPlanningWeekMeta({ naveScope, weekStart }),
    getPlanningWeekMetaAll({ weekStart }),
    getNavePersonnel(naveScope),
    getActiveProjectsWithLoad(naveScope),
    getHolidaysForRange(days[0], days[days.length - 1]),
    getAbsencesForRange(days[0], days[days.length - 1]),
    getPlanningWeights(ctx.naveId),
    getPlanningDeadlineSettings(ctx.naveId),
    getProcessBadgeStylesByCode(),
    getPriorPlanningAssignmentsForScope(naveScope, weekStart, {
      includeDraftPriorWeeks: true,
    }),
    listCatalogTimeDeviations(),
  ]);
  const [saturdayWork, saturdayPeople] = canManagePlanningRole
    ? await Promise.all([loadSaturdayWork(weekStart), listActivePeopleForExecutorPicker()])
    : [null, []];
  const weekQuickStatus = await getWeekPlanningRegistroStatusRange({
    naveScope,
    anchorWeekStart: weekStart,
    beforeWeeks: 8,
    afterWeeks: 12,
  });
  const weekQuickOptions = weekQuickStatus.map((row) => {
    const monday = getMondayOf(row.weekStart);
    const weekInfo = isoWeek(monday);
    return {
      weekIso: monday.toISOString().slice(0, 10),
      weekLabel: `S${String(weekInfo.week).padStart(2, "0")} · ${formatWeekRange(monday)}`,
      hasPlanning: row.hasPlanning,
      hasRegistros: row.hasRegistros,
    };
  });

  const holidayDates = expandHolidayRangesToIsoDays(
    holidays,
    days[0],
    days[days.length - 1] ?? days[0],
  );

  const crossNaveHours = await getCrossNavePlanningHoursForWeek({
    naveScope,
    weekStart,
    personIds: people.map((p) => p.id),
  });

  const priorPlannedHoursByTask = buildPriorPlannedHoursByTaskId(priorAssignments);
  const priorPlannedHoursByProject = buildPriorPlannedHoursByProjectId(
    projects,
    priorPlannedHoursByTask,
  );
  const priorPlannedEndByProject = buildPlannedEndByProjectId(
    projects,
    priorAssignments,
  );

  const coveredHoursByTask = await loadCoveredHoursByTask({
    where: {
      planning: {
        weekStart: { not: getMondayOf(weekStart) },
        ...(naveScope ? { naveId: { in: naveScope } } : {}),
      },
    },
    extraRows: planning?.assignments,
  });

  const summary = summarizePlanning(planning);
  const usedByDay = mergeHoursByDay(summary.byDay, crossNaveHours.byDay);
  const totalUsedHours = summary.totalHours + crossNaveHours.totalHours;
  const undoState = await getPlanningUndoState(
    getMondayOf(weekStart).toISOString(),
  );
  const capacity = computeCapacity(days, people, holidayDates, absences);

  const projectSummaryOptions = {
    priorPlannedHoursByTask,
    priorPlannedEndByProject,
    coveredHoursByTask,
  };
  const allProjects = summarizeAllActiveProjects(
    projects,
    planning,
    priorPlannedHoursByProject,
    projectSummaryOptions,
  );
  const unassignedProjects = summarizeUnassignedProjects(
    projects,
    planning,
    priorPlannedHoursByProject,
    { coveredHoursByTask },
  );

  const unassignedHours = unassignedProjects.reduce(
    (acc, p) => acc + p.remainingWorkHours,
    0,
  );
  const occupation = capacity.totalCapacity > 0
    ? Math.round((totalUsedHours / capacity.totalCapacity) * 100)
    : 0;

  const occupationSub =
    crossNaveHours.totalHours > 0
      ? `${occupation}% ocupación · ${formatHours(crossNaveHours.totalHours)} otras naves`
      : `${occupation}% ocupación`;

  const planningNotice = resolvePlanningEmptyNotice(ctx.role, {
    viewMode,
    planning,
    planningMeta,
  });
  const planningStatusKpi = resolvePlanningStatusKpi({
    role: ctx.role,
    viewMode,
    planning,
    planningMeta,
  });

  return (
    <PlanningJobProvider enabled={canManagePlanningRole}>
      <div className="p-6 lg:p-8 space-y-6">
        <PageHeader
        title={`Resumen S${week} · ${year}`}
        description={`Semana ${formatWeekRange(weekStart)}`}
        actions={
          <div className="flex items-center gap-2">
            <WeekNav
              weekLabel={`S${String(week).padStart(2, "0")} · ${formatWeekRange(weekStart)}`}
              weekIso={currentWeekIso}
              weekOptions={weekQuickOptions}
            />
            {ctx.naveId && canManagePlanningRole ? (
              <PlanningWeightsPopover
                initialWeights={planningWeights}
                initialDeadlineSettings={deadlineSettings}
                role={ctx.role}
              />
            ) : null}
            {canManagePlanningRole ? (
              <SaturdayWorkButton
                saturdayIso={saturdayOf(weekStart).toISOString().slice(0, 10)}
                current={saturdayWork}
                people={saturdayPeople.map((p) => ({ id: p.id, label: p.label }))}
              />
            ) : null}
            {canManagePlanningRole ? (
            <GenerateButton
              horizonDays={saturdayWork ? 6 : 5}
              weekStart={getMondayOf(weekStart).toISOString()}
              hasPlanning={weekMetaAll.hasPlanning}
              anyDraft={weekMetaAll.anyDraft}
              canUndo={undoState.canUndo}
              hasFuturePlannings={undoState.hasFuturePlannings}
              futurePlanningWeeks={undoState.futurePlanningWeeks}
              hasPublishedFuture={undoState.hasPublishedFuture}
              hasRegistros={undoState.hasRegistros}
              isPublished={undoState.isPublished}
              role={ctx.role}
              activeProjects={projects.map((p) => ({
                id: p.id,
                name: p.name,
                pendingHours: p.tasks.reduce((a, t) => a + t.pendingHours, 0),
              }))}
              disabled={!!ctx.naveId}
              disabledReason={
                ctx.naveId
                  ? "El planning se genera, publica y deshace para todas las naves. Quita el filtro de nave."
                  : undefined
              }
            />
            ) : null}
          </div>
        }
      />

      {canManagePlanningRole ? <PlanningJobBanner /> : null}

      {timeDeviations.alertCount > 0 && (
        <Card className="border-amber-500/40 bg-amber-500/5">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div className="flex items-center gap-2 text-sm">
              <AlertTriangle className="size-4 text-amber-600 shrink-0" />
              <span>
                {timeDeviations.alertCount} desviación
                {timeDeviations.alertCount !== 1 ? "es" : ""} de tiempos respecto al catálogo
              </span>
            </div>
            <Link
              href="/dashboard/desviaciones-tiempos"
              className="inline-flex items-center justify-center rounded-md border border-input bg-background px-3 py-1.5 text-sm font-medium hover:bg-accent"
            >
              Ver desviaciones
            </Link>
          </CardContent>
        </Card>
      )}

      <PlanningEmptyNotice
        hiddenDraft={planningNotice.hiddenDraft}
        noPublished={planningNotice.noPublished}
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi
          label="Capacidad equipo"
          value={`${formatHours(capacity.totalCapacity)}`}
          sub={`${people.length} operarios × ${days.length} días`}
          icon={<Users className="size-4" />}
        />
        <Kpi
          label="Horas asignadas"
          value={`${formatHours(totalUsedHours)}`}
          sub={occupationSub}
          icon={<TrendingUp className="size-4" />}
          highlight={occupation > 95 ? "warn" : occupation > 0 ? "ok" : "muted"}
        />
        <Kpi
          label="Sin asignar"
          value={String(unassignedProjects.length)}
          sub={`${formatHours(unassignedHours)} pendientes`}
          icon={<AlertTriangle className="size-4" />}
          highlight={unassignedProjects.length > 0 ? "warn" : "ok"}
        />
        <Kpi
          label="Estado planning"
          value={planningStatusKpi.value}
          sub={planningStatusKpi.sub}
          icon={
            planningStatusKpi.showCheckIcon ? (
              <CheckCircle2 className="size-4" />
            ) : (
              <Sparkles className="size-4" />
            )
          }
          highlight={planningStatusKpi.highlight}
        />
      </div>

      <div className={`grid gap-3 ${days.length === 6 ? "grid-cols-6" : "grid-cols-5"}`}>
        {days.map((day, idx) => {
          const dayKey = day.toISOString().slice(0, 10);
          const used = usedByDay.get(dayKey) ?? 0;
          const cap = capacity.byDay.get(dayKey) ?? 0;
          const pct = cap > 0 ? Math.round((used / cap) * 100) : 0;
          const isHoliday = holidayDates.has(dayKey);
          return (
            <Card key={dayKey} className="text-center">
              <CardContent className="py-3">
                <div className="text-[10px] font-bold tracking-widest text-muted-foreground">
                  {DAY_LABELS[idx]} {day.getUTCDate()}/{day.getUTCMonth() + 1}
                </div>
                {isHoliday ? (
                  <div className="text-xs text-muted-foreground mt-2 italic">
                    Festivo
                  </div>
                ) : (
                  <>
                    <div className="text-2xl font-black mt-1">{pct}%</div>
                    <div className="h-1.5 rounded-full bg-secondary mt-2 overflow-hidden">
                      <div
                        className="h-full transition-all"
                        style={{
                          width: `${Math.min(100, pct)}%`,
                          background:
                            pct > 95
                              ? "var(--destructive)"
                              : pct > 80
                                ? "#A16207"
                                : "var(--primary)",
                        }}
                      />
                    </div>
                    <div className="text-[10px] text-muted-foreground mt-1">
                      {formatHours(used)} / {formatHours(cap)}
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      <Card>
        <CardHeader className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <CalendarClock className="size-4" />
            Proyectos
          </CardTitle>
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              Progreso global, entregas y fin estimado (orientativo según capacidad del equipo).
            </p>
            {canManagePlanningRole ? (
              <GlobalProjectPresetControl />
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          <Tabs defaultValue="todos">
            <TabsList className="m-4 mb-0">
              <TabsTrigger value="todos">Todos ({allProjects.length})</TabsTrigger>
              <TabsTrigger value="sin-asignar">
                Sin asignar ({unassignedProjects.length})
              </TabsTrigger>
            </TabsList>
            <TabsContent value="todos" className="mt-0">
              <ProjectsTable
                rows={allProjects}
                showAssigned
                showExpected
                canManage={canManagePlanningRole}
                processStyles={processStyles}
              />
            </TabsContent>
            <TabsContent value="sin-asignar" className="mt-0">
              <ProjectsTable
                rows={unassignedProjects}
                canManage={canManagePlanningRole}
                processStyles={processStyles}
                emptyMessage={
                  planning
                    ? "Todos los proyectos con carga pendiente tienen horas en esta semana"
                    : "No hay proyectos con horas pendientes"
                }
              />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {canManagePlanningRole && planning && planning.assignments.length === 0 && (
        <div className="rounded-lg border border-yellow-300 bg-yellow-50 p-4 text-sm text-yellow-900">
          Borrador generado sin asignaciones. Revisa los proyectos pendientes y vuelve a generar tras añadir tareas.
        </div>
      )}
      </div>
    </PlanningJobProvider>
  );
}

interface ProjectTableRow {
  projectId: string;
  name: string;
  code: string;
  planningPreset: "A_TIEMPO" | "EQUILIBRADO" | "MIN_COSTE";
  planningCostPriority: number;
  planningStability: number;
  planningDeadlineBoost: number;
  deliveryDate: Date | null;
  estimatedHours: number;
  doneHours: number;
  pendingHours: number;
  remainingWorkHours: number;
  weekScopeHours: number;
  assignedThisWeek?: number;
  progressPct: number;
  expectedProgressPct?: number;
  doneProgressPct: number;
  priorPlannedProgressPct: number;
  weekPlannedProgressPct: number;
  risk: "OK" | "ATENCION" | "RIESGO" | "SIN_FECHA";
  daysLeft: number | null;
  expectedCompletion?: Date | null;
  pendingProcesses: ProcessCode[];
}

function ProjectsTable({
  rows,
  showAssigned,
  showExpected,
  canManage = false,
  processStyles,
  emptyMessage = "No hay proyectos",
}: {
  rows: ProjectTableRow[];
  showAssigned?: boolean;
  showExpected?: boolean;
  canManage?: boolean;
  processStyles: Map<string, ProcessBadgeStyle>;
  emptyMessage?: string;
}) {
  const colSpan =
    9 + (showAssigned ? 1 : 0) + (showExpected ? 1 : 0) + (canManage ? 1 : 0);

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Proyecto</TableHead>
          <TableHead>Avance</TableHead>
          <TableHead>Riesgo</TableHead>
          <TableHead>Entrega</TableHead>
          <TableHead>Días</TableHead>
          {showExpected ? <TableHead>Fin est.</TableHead> : null}
          {showAssigned ? (
            <TableHead className="text-right">Asign. sem.</TableHead>
          ) : null}
          <TableHead className="text-right" title="Horas de planificación de esta semana">
            Est. sem.
          </TableHead>
          <TableHead className="text-right">Hecho</TableHead>
          <TableHead className="text-right" title="Horas aún por planificar">
            Pend. planif.
          </TableHead>
          <TableHead>Procesos</TableHead>
          {canManage ? <TableHead>Estrategia</TableHead> : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.length === 0 ? (
          <TableRow>
            <TableCell colSpan={colSpan} className="text-center text-muted-foreground py-8">
              {emptyMessage}
            </TableCell>
          </TableRow>
        ) : (
          rows.map((row) => (
                  <TableRow key={row.projectId}>
                    <TableCell>
                      <Link
                        href={`/dashboard/proyectos/${row.projectId}`}
                        className="font-semibold text-sm hover:underline"
                      >
                        {row.name}
                      </Link>
                      <div className="text-[10px] text-muted-foreground font-mono">
                        {row.code}
                      </div>
                    </TableCell>
                    <TableCell>
                      <WeekProgressBar
                        donePct={row.doneProgressPct}
                        priorPlannedPct={row.priorPlannedProgressPct}
                        weekPlannedPct={row.weekPlannedProgressPct}
                      />
                    </TableCell>
                    <TableCell>
                      <RiskBadge level={row.risk} />
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {formatShortDateTime(row.deliveryDate)}
                    </TableCell>
                    <TableCell>
                      <span
                        className={
                          row.daysLeft != null && row.daysLeft <= 7
                            ? "text-destructive font-bold"
                            : "text-muted-foreground"
                        }
                      >
                        {row.daysLeft != null ? `${row.daysLeft}d` : "—"}
                      </span>
                    </TableCell>
                    {showExpected ? (
                      <TableCell className="font-mono text-xs">
                        {row.expectedCompletion
                          ? formatShortDate(row.expectedCompletion)
                          : "—"}
                      </TableCell>
                    ) : null}
                    {showAssigned ? (
                      <TableCell className="text-right font-mono text-xs">
                        {formatHours(row.assignedThisWeek ?? 0)}
                      </TableCell>
                    ) : null}
                    <TableCell className="text-right font-mono text-xs">
                      {formatHours(row.weekScopeHours)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs text-emerald-700">
                      {formatHours(row.doneHours)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs font-semibold">
                      {formatHours(row.pendingHours)}
                    </TableCell>
                    <TableCell className="whitespace-normal min-w-0">
                      <div className="flex max-w-full flex-wrap gap-1 overflow-hidden">
                        {row.pendingProcesses.slice(0, 5).map((p) => (
                          <ProcessBadge
                            key={p}
                            code={p}
                            definition={processStyles.get(p)}
                            truncate
                            className="max-w-[140px]"
                          />
                        ))}
                        {row.pendingProcesses.length > 5 ? (
                          <Badge variant="secondary" className="text-[10px]">
                            +{row.pendingProcesses.length - 5}
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>
                    {canManage ? (
                      <TableCell className="align-top">
                        <ProjectStrategyControls
                          projectId={row.projectId}
                          planningPreset={row.planningPreset}
                          planningCostPriority={row.planningCostPriority}
                          planningStability={row.planningStability}
                          planningDeadlineBoost={row.planningDeadlineBoost}
                        />
                      </TableCell>
                    ) : null}
                  </TableRow>
          ))
        )}
      </TableBody>
    </Table>
  );
}

interface KpiProps {
  label: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
  highlight?: "ok" | "warn" | "muted";
}

function Kpi({ label, value, sub, icon, highlight }: KpiProps) {
  const valueColor =
    highlight === "ok"
      ? "text-emerald-600"
      : highlight === "warn"
        ? "text-red-600"
        : "text-foreground";
  return (
    <Card>
      <CardContent className="py-4 px-5">
        <div className="flex items-center justify-between">
          <div className="text-[10px] font-bold tracking-widest text-muted-foreground uppercase">
            {label}
          </div>
          <span className="text-muted-foreground">{icon}</span>
        </div>
        <div className={`text-3xl font-black mt-1 ${valueColor}`}>{value}</div>
        <div className="text-[11px] text-muted-foreground mt-1">{sub}</div>
      </CardContent>
    </Card>
  );
}

function computeCapacity(
  days: Date[],
  people: Awaited<ReturnType<typeof getNavePersonnel>>,
  holidayDates: Set<string>,
  absences: Awaited<ReturnType<typeof getAbsencesForRange>>,
): { totalCapacity: number; byDay: Map<string, number> } {
  const byDay = new Map<string, number>();
  let total = 0;
  for (const day of days) {
    const key = day.toISOString().slice(0, 10);
    const isHoliday = holidayDates.has(key);
    let cap = 0;
    for (const person of people) {
      const schedule = personScheduleContextFromPerson(person);
      const absenceHours = sumEffectiveAbsenceHoursForPersonOnDay(
        absences,
        person.id,
        key,
        person.workWindows,
      );
      cap += computePersonDayCapacityHours({
        day,
        weekly: schedule.weekly,
        overrides: schedule.overrides,
        absenceHours,
        isHoliday,
      });
    }
    byDay.set(key, cap);
    total += cap;
  }
  return { totalCapacity: total, byDay };
}
