import { describe, expect, it } from "vitest";
import {
  openWorkOrderFields,
  propagateWorkOrderOwnerByTaskId,
} from "../planning";

const openWo = { status: "OPEN" as const };

describe("propagateWorkOrderOwnerByTaskId", () => {
  it("propagates owner from one task to all in the same work order", () => {
    const owner = propagateWorkOrderOwnerByTaskId(
      [
        { id: "t1", workOrderId: "wo-1", workOrderSequence: 0, workOrder: openWo },
        { id: "t2", workOrderId: "wo-1", workOrderSequence: 1, workOrder: openWo },
        { id: "t3", workOrderId: "wo-2", workOrderSequence: 0, workOrder: openWo },
      ],
      new Map([["t1", "person-a"]]),
    );
    expect(owner.get("t1")).toBe("person-a");
    expect(owner.get("t2")).toBe("person-a");
    expect(owner.get("t3")).toBeUndefined();
  });

  it("uses the earliest sequenced task that already has an owner", () => {
    const owner = propagateWorkOrderOwnerByTaskId(
      [
        { id: "t1", workOrderId: "wo-1", workOrderSequence: 1, workOrder: openWo },
        { id: "t2", workOrderId: "wo-1", workOrderSequence: 0, workOrder: openWo },
      ],
      new Map([
        ["t1", "person-late"],
        ["t2", "person-first"],
      ]),
    );
    expect(owner.get("t1")).toBe("person-first");
    expect(owner.get("t2")).toBe("person-first");
  });
});

describe("openWorkOrderFields", () => {
  it("returns null fields for closed work orders", () => {
    expect(
      openWorkOrderFields({
        id: "t1",
        workOrderId: "wo-1",
        workOrderSequence: 1,
        workOrder: { status: "CLOSED" },
      }),
    ).toEqual({ workOrderId: null, workOrderSequence: null });
  });

  it("keeps fields for open work orders", () => {
    expect(
      openWorkOrderFields({
        id: "t1",
        workOrderId: "wo-1",
        workOrderSequence: 2,
        workOrder: { status: "OPEN" },
      }),
    ).toEqual({ workOrderId: "wo-1", workOrderSequence: 2 });
  });
});
