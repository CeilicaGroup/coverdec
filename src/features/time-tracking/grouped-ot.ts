export interface GroupedOtMeasureTask {
  lamp: {
    surfaceM2: number | null;
    units: number;
  } | null;
  lampElement: {
    surfaceM2: number | null;
    units: number;
  } | null;
}

export interface GroupedOtTimeRange {
  startedAt: Date;
  endedAt: Date;
}

export interface GroupedOtEntrySegment {
  startedAt: Date;
  endedAt: Date;
  hours: number;
}

export function taskMeasureForGroupedOt(task: GroupedOtMeasureTask): number {
  const lampElementMeasure =
    task.lampElement?.surfaceM2 && task.lampElement.surfaceM2 > 0
      ? task.lampElement.surfaceM2 * Math.max(1, task.lampElement.units)
      : null;
  if (lampElementMeasure && lampElementMeasure > 0) return lampElementMeasure;

  const lampMeasure =
    task.lamp?.surfaceM2 && task.lamp.surfaceM2 > 0
      ? task.lamp.surfaceM2 * Math.max(1, task.lamp.units)
      : null;
  if (lampMeasure && lampMeasure > 0) return lampMeasure;

  return 1;
}

function distributeHoursByWeights(totalHours: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const sumWeights = weights.reduce((sum, value) => sum + value, 0);
  if (sumWeights <= 0) {
    return weights.map(() => totalHours / weights.length);
  }

  return weights.map((weight) => (totalHours * weight) / sumWeights);
}

export function distributeHoursByMeasure(
  totalHours: number,
  tasks: GroupedOtMeasureTask[],
): number[] {
  return distributeHoursByWeights(totalHours, tasks.map(taskMeasureForGroupedOt));
}

/** Reparto proporcional por horas estimadas de cada producto de la OT. */
export function distributeHoursByEstimatedHours(
  totalHours: number,
  tasks: { estimatedHours: number }[],
): number[] {
  return distributeHoursByWeights(
    totalHours,
    tasks.map((task) => Math.max(0, task.estimatedHours)),
  );
}

/**
 * Reparte los rangos, en orden, entre las tareas en proporción a sus horas. Trabaja en milisegundos
 * enteros y acumulados, así que los tramos cubren los rangos exactamente, sin huecos ni restos.
 */
export function splitRangesByTaskHours(
  ranges: GroupedOtTimeRange[],
  taskHours: number[],
): GroupedOtEntrySegment[][] {
  const allocations: GroupedOtEntrySegment[][] = taskHours.map(() => []);
  const totalMs = ranges.reduce((sum, r) => sum + (r.endedAt.getTime() - r.startedAt.getTime()), 0);
  const totalHours = taskHours.reduce((sum, hours) => sum + hours, 0);
  // Hasta qué milisegundo trabajado llega cada tarea.
  let accumulated = 0;
  const taskEnds = taskHours.map((hours, index) => {
    accumulated += hours;
    return index === taskHours.length - 1 ? totalMs : Math.round((totalMs * accumulated) / totalHours);
  });

  let taskIndex = 0;
  let workedMs = 0;
  for (const range of ranges) {
    let currentMs = range.startedAt.getTime();
    const endMs = range.endedAt.getTime();
    while (currentMs < endMs) {
      while (taskEnds[taskIndex]! <= workedMs) taskIndex += 1;
      const chunkMs = Math.min(endMs - currentMs, taskEnds[taskIndex]! - workedMs);
      allocations[taskIndex]!.push({
        startedAt: new Date(currentMs),
        endedAt: new Date(currentMs + chunkMs),
        hours: chunkMs / 3600000,
      });
      currentMs += chunkMs;
      workedMs += chunkMs;
    }
  }

  return allocations;
}
