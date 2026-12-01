import { madridDateIso } from "@/features/attendance/madrid-time";

export interface ExecutorAssignmentRow {
  id: string;
  personId: string;
  date: Date;
  startSlot: number;
  endSlot: number;
}

export interface ExecutorChangePlan {
  /** Assignment row ids to delete (people dropped from the executor set). */
  rowIdsToDelete: string[];
  /** Brand-new rows: the template row to mirror (same date/slot/hours) and who gets it. */
  rowsToAdd: Array<{ personId: string; templateRowId: string }>;
}

/**
 * Diffs a task's current PlanningAssignment rows against a newly chosen
 * executor set: which rows to drop and which rows each person is missing
 * (duplicated, not split) — all of them if they're new to the task, or only
 * the newly planned ones if they already had part of it.
 *
 * The template always comes from ONE person's rows — preferably someone
 * being kept, otherwise whoever was already there — never a mix of two
 * different people's slices.
 */
export function planExecutorChanges(
  existingRows: ExecutorAssignmentRow[],
  personIds: string[],
): ExecutorChangePlan {
  const rowsByPerson = new Map<string, ExecutorAssignmentRow[]>();
  for (const row of existingRows) {
    const list = rowsByPerson.get(row.personId) ?? [];
    list.push(row);
    rowsByPerson.set(row.personId, list);
  }

  const rowIdsToDelete = [...rowsByPerson.entries()]
    .filter(([personId]) => !personIds.includes(personId))
    .flatMap(([, rows]) => rows.map((r) => r.id));

  const templatePersonId =
    personIds.find((id) => rowsByPerson.has(id)) ?? [...rowsByPerson.keys()][0];
  const templateRows = templatePersonId ? rowsByPerson.get(templatePersonId)! : [];
  const slotKey = (r: ExecutorAssignmentRow) => `${r.date.getTime()}|${r.startSlot}|${r.endSlot}`;

  const rowsToAdd = personIds.flatMap((personId) => {
    const own = new Set((rowsByPerson.get(personId) ?? []).map(slotKey));
    return templateRows
      .filter((r) => !own.has(slotKey(r)))
      .map((r) => ({ personId, templateRowId: r.id }));
  });

  return { rowIdsToDelete, rowsToAdd };
}

/**
 * Día de planning (medianoche UTC, como PlanningAssignment.date) de hoy en
 * Madrid. Elegir ejecutores solo toca franjas desde hoy: lo pasado es historia.
 */
export function todayPlanningDate(now: Date = new Date()): Date {
  return new Date(`${madridDateIso(now)}T00:00:00.000Z`);
}
