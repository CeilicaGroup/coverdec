import { describe, expect, it } from "vitest";
import {
  distributeHoursByEstimatedHours,
  distributeHoursByMeasure,
  splitRangesByTaskHours,
  taskMeasureForGroupedOt,
} from "../grouped-ot";

describe("grouped ot distribution", () => {
  it("uses lampElement surface * units when available", () => {
    expect(
      taskMeasureForGroupedOt({
        lamp: { surfaceM2: 2, units: 1 },
        lampElement: { surfaceM2: 1.5, units: 3 },
      }),
    ).toBe(4.5);
  });

  it("distributes proportionally and preserves exact total hours", () => {
    const distributed = distributeHoursByMeasure(5, [
      { lamp: { surfaceM2: 1, units: 1 }, lampElement: null },
      { lamp: { surfaceM2: 2, units: 1 }, lampElement: null },
    ]);
    expect(distributed[0]).toBeCloseTo(1.666667, 6);
    expect(distributed[1]).toBeCloseTo(3.333333, 6);
    expect(distributed.reduce((sum, value) => sum + value, 0)).toBeCloseTo(5, 6);
  });

  it("falls back to uniform distribution when no measures are available", () => {
    const distributed = distributeHoursByMeasure(3, [
      { lamp: { surfaceM2: null, units: 1 }, lampElement: null },
      { lamp: { surfaceM2: null, units: 1 }, lampElement: null },
      { lamp: null, lampElement: null },
    ]);
    expect(distributed[0]).toBeCloseTo(1, 8);
    expect(distributed[1]).toBeCloseTo(1, 8);
    expect(distributed[2]).toBeCloseTo(1, 8);
  });

  it("distributes by estimated hours like the OT product example", () => {
    const distributed = distributeHoursByEstimatedHours(6, [
      { estimatedHours: 3 },
      { estimatedHours: 2 },
      { estimatedHours: 1.5 },
    ]);
    expect(distributed[0]).toBeCloseTo(2.769231, 5);
    expect(distributed[1]).toBeCloseTo(1.846154, 5);
    expect(distributed[2]).toBeCloseTo(1.384615, 5);
    expect(distributed.reduce((sum, value) => sum + value, 0)).toBeCloseTo(6, 6);
  });

  it("falls back to uniform distribution when estimated hours are zero", () => {
    const distributed = distributeHoursByEstimatedHours(3, [
      { estimatedHours: 0 },
      { estimatedHours: 0 },
      { estimatedHours: 0 },
    ]);
    expect(distributed[0]).toBeCloseTo(1, 8);
    expect(distributed[1]).toBeCloseTo(1, 8);
    expect(distributed[2]).toBeCloseTo(1, 8);
  });

  it("reparte cualquier duración entre cualquier número de piezas sin perder ni un milisegundo", () => {
    const start = Date.parse("2026-01-01T08:00:00.000Z");
    const minute = 60_000;
    const durations = [
      1, 7, 999, 70 * minute, 3_661_001,
      ...Array.from({ length: 120 }, (_, i) => (i * 5 + 1) * minute),
      ...Array.from({ length: 100 }, (_, i) => 1 + i * 148_493 + (i % 7) * 13),
    ];
    const weightSets = [[2], [2, 2], [1, 1, 1], [3, 2, 1.5], [0, 0, 0], [0.1, 0, 2.7, 0.33], Array(7).fill(0.35), Array(260).fill(2)];
    for (const ms of durations) {
      // Un rango seguido y el mismo tiempo partido en dos con un hueco.
      const half = Math.floor(ms / 2);
      const rangeSets = [
        [[start, start + ms]],
        [[start, start + half], [start + half + minute, start + ms + minute]],
      ];
      for (const weights of weightSets) {
        for (const set of rangeSets) {
          const ranges = set.map(([a, b]) => ({ startedAt: new Date(a!), endedAt: new Date(b!) }));
          const hours = distributeHoursByEstimatedHours(ms / 3_600_000, weights.map((estimatedHours) => ({ estimatedHours })));
          const segments = splitRangesByTaskHours(ranges, hours).flat();
          const label = `${ms} ms entre ${weights.length}`;
          const total = segments.reduce((sum, s) => sum + (s.endedAt.getTime() - s.startedAt.getTime()), 0);
          expect(total, label).toBe(ms);
          expect(Math.abs(segments.reduce((sum, s) => sum + s.hours, 0) - ms / 3_600_000), label).toBeLessThan(1e-9);
          for (const [i, s] of segments.entries()) {
            if (s.endedAt <= s.startedAt) throw new Error(`tramo vacío: ${label}`);
            if (i > 0 && s.startedAt < segments[i - 1]!.endedAt) throw new Error(`solape: ${label}`);
          }
        }
      }
    }
  });

  it("splits timeline ranges according to assigned task hours", () => {
    const allocations = splitRangesByTaskHours(
      [
        {
          startedAt: new Date("2026-01-01T08:00:00.000Z"),
          endedAt: new Date("2026-01-01T09:00:00.000Z"),
        },
        {
          startedAt: new Date("2026-01-01T10:00:00.000Z"),
          endedAt: new Date("2026-01-01T12:00:00.000Z"),
        },
      ],
      [1.5, 1.5],
    );
    expect(allocations).toHaveLength(2);
    expect(allocations[0].reduce((sum, segment) => sum + segment.hours, 0)).toBeCloseTo(1.5, 8);
    expect(allocations[1].reduce((sum, segment) => sum + segment.hours, 0)).toBeCloseTo(1.5, 8);
    const total = allocations
      .flat()
      .reduce((sum, segment) => sum + segment.hours, 0);
    expect(total).toBeCloseTo(3, 8);
  });
});
