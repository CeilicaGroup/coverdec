import { taskChainKey } from "@/features/planning/task-chain-key";

export interface ChainTask {
  id: string;
  lampId: string;
  lampElementId: string | null;
  order: number;
  process: string;
  isCompleted: boolean;
  signoffAll: boolean;
  signoffCount: number;
}

/**
 * Por qué no se puede empezar una tarea, o null. Misma regla que `isTaskUnlocked` en el servidor:
 * la bloquea cualquier proceso anterior pendiente de su mismo elemento (no de toda la lámpara).
 */
export function taskBlockedReason(
  task: Pick<ChainTask, "lampId" | "lampElementId" | "order">,
  /** Tareas de la cadena; las de otros elementos se ignoran. */
  chain: ChainTask[],
  ctx: {
    processLabels: Record<string, string>;
    waitHoursByProcess: Map<string, number>;
    lastEndedByTask: Map<string, Date>;
    now: Date;
  },
): string | null {
  const previous = chain
    .filter((x) => taskChainKey(x) === taskChainKey(task) && x.order < task.order)
    .sort((a, b) => b.order - a.order);

  const pending = previous.find((x) => !x.isCompleted);
  if (pending) {
    const label = ctx.processLabels[pending.process] ?? pending.process;
    return pending.signoffAll && pending.signoffCount > 0
      ? `Bloqueada: ${label} está pendiente de que la termine otro operario.`
      : `Bloqueada: aún no se ha completado ${label}.`;
  }

  const last = previous[0];
  const waitHours = last ? (ctx.waitHoursByProcess.get(last.process) ?? 0) : 0;
  const lastEnded = last ? ctx.lastEndedByTask.get(last.id) : undefined;
  if (waitHours <= 0 || !lastEnded) return null;
  const unlockAt = new Date(lastEnded.getTime() + waitHours * 3600000);
  if (unlockAt <= ctx.now) return null;
  return `En espera por secado hasta ${unlockAt.toLocaleString("es-ES", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })}.`;
}
