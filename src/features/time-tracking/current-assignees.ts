export interface AssigneeRow {
  personId: string;
  date: Date;
  planning: { weekStart: Date };
}

/**
 * Quién tiene ahora una tarea según sus filas de planning: los de hoy en adelante si hay; si no,
 * los de la última semana en que se planificó. Así, al replanificar, manda la asignación nueva.
 */
export function currentAssigneeIds(rows: AssigneeRow[], today: Date): Set<string> {
  const upcoming = rows.filter((row) => row.date.getTime() >= today.getTime());
  const lastWeek = Math.max(...rows.map((row) => row.planning.weekStart.getTime()));
  const current =
    upcoming.length > 0 ? upcoming : rows.filter((row) => row.planning.weekStart.getTime() === lastWeek);
  return new Set(current.map((row) => row.personId));
}
