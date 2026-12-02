import { MANUAL_ESTIMATION_PROCESS } from "@/lib/manual-lamp";
import type { EnginePerson } from "./engine/types";

/** Igual que `pick_candidates` del solver: primero responsables, luego apoyo, como mucho 3. */
const MAX_CANDIDATES_PER_TASK = 3;

export function solverCandidates(
  people: EnginePerson[],
  process: string,
  naveId: string,
): EnginePerson[] {
  const inNave = people.filter((p) => p.naveId === naveId);
  if (process === MANUAL_ESTIMATION_PROCESS) return inNave;
  return [
    ...inNave.filter((p) => p.primary.includes(process)),
    ...inNave.filter((p) => p.fallback.includes(process) && !p.primary.includes(process)),
  ].slice(0, MAX_CANDIDATES_PER_TASK);
}

/**
 * Por qué una tarea no tiene a nadie posible esta semana (o `null` si lo tiene). El solver, con una
 * sola tarea así, no devuelve nada: se quita antes y queda sin asignar con este motivo.
 */
export function unstaffedReason(
  task: { process: string; naveId: string; requiredWorkers?: number },
  people: EnginePerson[],
  hasRoom: (personId: string) => boolean,
  labelOf: (personId: string) => string,
): string | null {
  const required = task.requiredWorkers ?? 1;
  const candidates = solverCandidates(people, task.process, task.naveId);
  const available = candidates.filter((p) => hasRoom(p.id));
  if (available.length >= required) return null;
  if (candidates.length === 0) {
    return `sin asignar: nadie de la nave tiene la especialidad «${task.process}»`;
  }
  const busy = candidates.filter((p) => !hasRoom(p.id)).map((p) => labelOf(p.id));
  if (required > 1 && available.length > 0) {
    return `sin asignar: hacen falta ${required} operarios a la vez con «${task.process}» y esta semana solo puede ${available.map((p) => labelOf(p.id)).join(", ")} (${busy.join(", ")}: ausente o sin hueco)`;
  }
  return `sin asignar: nadie con «${task.process}» puede esta semana (${busy.join(", ")}: ausente o sin hueco)`;
}
