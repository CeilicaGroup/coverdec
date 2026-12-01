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

interface WithPerson {
  personId: string;
  person: { isActive: boolean };
}

/**
 * «Firman todos»: quién tiene que firmar una tarea. Los elegidos a mano para la OT y los que la tienen
 * ahora en el planning, sin personas dadas de baja. La usan la firma y la cola: lo que se exige se ve.
 */
export function requiredSignerIds(
  rows: (AssigneeRow & WithPerson)[],
  executors: WithPerson[],
  today: Date,
): Set<string> {
  const inactive = new Set([...rows, ...executors].filter((r) => !r.person.isActive).map((r) => r.personId));
  const ids = [...executors.map((e) => e.personId), ...currentAssigneeIds(rows, today)];
  return new Set(ids.filter((id) => !inactive.has(id)));
}

/**
 * «Firman todos»: si una tarea abierta le toca a esta persona. Le toca si tiene que firmarla y aún no
 * lo ha hecho; si ya han firmado todos y sigue abierta (se cambió quién firma), cualquiera la cierra.
 */
export function isPendingFor(personId: string, required: Set<string>, signedIds: string[]): boolean {
  if (!required.has(personId)) return false;
  return !signedIds.includes(personId) || [...required].every((id) => signedIds.includes(id));
}
