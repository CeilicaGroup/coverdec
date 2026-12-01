import { describe, expect, it } from "vitest";
import { planExecutorChanges } from "../plan-executor-changes";

const row = (id: string, personId: string, date = "2026-05-06", startSlot = 0) => ({
  id,
  personId,
  date: new Date(`${date}T00:00:00.000Z`),
  startSlot,
  endSlot: startSlot + 2,
});

describe("planExecutorChanges", () => {
  it("adds a second executor by cloning the existing person's rows", () => {
    const plan = planExecutorChanges([row("r1", "p1"), row("r2", "p1", "2026-05-07")], ["p1", "p2"]);
    expect(plan).toEqual({
      rowIdsToDelete: [],
      rowsToAdd: [
        { personId: "p2", templateRowId: "r1" },
        { personId: "p2", templateRowId: "r2" },
      ],
    });
  });

  it("removes a dropped executor's rows", () => {
    const plan = planExecutorChanges([row("r1", "p1"), row("r2", "p2")], ["p1"]);
    expect(plan).toEqual({ rowIdsToDelete: ["r2"], rowsToAdd: [] });
  });

  it("swaps one executor for another using the kept person's rows as template", () => {
    const plan = planExecutorChanges([row("r1", "p1"), row("r2", "p2")], ["p1", "p3"]);
    expect(plan).toEqual({
      rowIdsToDelete: ["r2"],
      rowsToAdd: [{ personId: "p3", templateRowId: "r1" }],
    });
  });

  it("replaces the only executor mirroring their rows", () => {
    const plan = planExecutorChanges([row("r1", "p1")], ["p2"]);
    expect(plan).toEqual({
      rowIdsToDelete: ["r1"],
      rowsToAdd: [{ personId: "p2", templateRowId: "r1" }],
    });
  });

  it("is a no-op when the executor set is unchanged", () => {
    const plan = planExecutorChanges([row("r1", "p1"), row("r2", "p2")], ["p1", "p2"]);
    expect(plan).toEqual({ rowIdsToDelete: [], rowsToAdd: [] });
  });

  it("gives the second executor only the newly planned rows they are missing", () => {
    const plan = planExecutorChanges(
      [row("r1", "p1"), row("r2", "p2"), row("new", "p1", "2026-05-07"), row("later", "p1", "2026-05-06", 4)],
      ["p1", "p2"],
    );
    expect(plan).toEqual({
      rowIdsToDelete: [],
      rowsToAdd: [
        { personId: "p2", templateRowId: "new" },
        { personId: "p2", templateRowId: "later" },
      ],
    });
  });

  it("does nothing when there are no existing rows", () => {
    expect(planExecutorChanges([], ["p1"])).toEqual({ rowIdsToDelete: [], rowsToAdd: [] });
  });
});
