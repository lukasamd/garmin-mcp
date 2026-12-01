import { Encoder, Profile } from "@garmin/fitsdk";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { addDays, dateWindows, daysBetween, isValidDate, today } from "../src/garmin/dates";
import { MAX_RECORD_BUCKETS, decodeFit, distanceSplits, downsample, heartRateChanges, summarizeBuckets, targetHeartRate, unzipActivity } from "../src/garmin/fit";
import { MAX_RESULT_CHARS, jsonResult } from "../src/mcp/result";
import { activityTotals, aggregate, sportOf, summarizeSleep } from "../src/mcp/summaries";

describe("dates", () => {
  it("resolves today in the configured time zone", () => {
    const lateEvening = new Date("2026-11-03T23:30:00Z");
    expect(today("Europe/Madrid", lateEvening)).toBe("2026-11-04");
    expect(today("America/New_York", lateEvening)).toBe("2026-11-03");
  });

  it("splits ranges into windows without gaps or overlaps", () => {
    expect(dateWindows("2026-01-01", "2026-02-15", 28)).toEqual([
      ["2026-01-01", "2026-01-28"],
      ["2026-01-29", "2026-02-15"],
    ]);
    expect(dateWindows("2026-03-01", "2026-03-01", 31)).toEqual([["2026-03-01", "2026-03-01"]]);
  });

  it("does date arithmetic across month and DST boundaries", () => {
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(daysBetween("2026-10-24", "2026-10-26")).toBe(3);
    expect(isValidDate("2026-02-29")).toBe(false);
    expect(isValidDate("2028-02-29")).toBe(true);
  });
});

describe("jsonResult", () => {
  it("drops nulls and omitted keys", () => {
    const result = jsonResult({ a: 1, b: null, samples: [1, 2], nested: { c: null, d: 2 } }, { omit: ["samples"] });
    expect(result.content.at(-1)).toEqual({ type: "text", text: '{"a":1,"nested":{"d":2}}' });
  });

  it("turns epoch timestamps into ISO strings and trims float noise", () => {
    const result = jsonResult({
      sleepStartTimestampGMT: 1767997800000,
      sleepStartTimestampLocal: 1768001400000,
      averageSpeed: 0.8330000162124634,
      steps: 12345,
    });
    expect(JSON.parse((result.content.at(-1) as { text: string }).text)).toEqual({
      sleepStartTimestampGMT: "2026-01-09T22:30:00.000Z",
      sleepStartTimestampLocal: "2026-01-09T23:30:00.000",
      averageSpeed: 0.833,
      steps: 12345,
    });
  });

  it("explains an empty answer instead of returning null", () => {
    expect(jsonResult(null).content[0]).toMatchObject({ text: expect.stringContaining("no data") });
  });

  it("truncates large arrays and says so", () => {
    const rows = Array.from({ length: 2000 }, (_, index) => ({ index, padding: "x".repeat(100) }));
    const result = jsonResult(rows);
    const body = result.content.at(-1) as { text: string };
    expect(body.text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Truncated") });
  });

  it("rejects large objects with an actionable error", () => {
    const result = jsonResult({ blob: "x".repeat(MAX_RESULT_CHARS + 1) });
    expect(result.isError).toBe(true);
  });
});

describe("downsample", () => {
  it("keeps the first and last items", () => {
    const sample = downsample([...Array(1000).keys()], 5);
    expect(sample).toEqual([0, 250, 500, 749, 999]);
  });
});

describe("FIT accuracy", () => {
  const at = (s: number) => new Date(s * 1000);
  it("keeps elapsed time across sparse records and uses timer events for a short pause", () => {
    const records = [{ timestamp: at(0), distance: 0 }, { timestamp: at(31), distance: 100 }, { timestamp: at(62), distance: 200 }];
    expect(distanceSplits(records, 1000)[0]).toMatchObject({ distanceMeters: 200, seconds: 62 });
    const events = [{ event: "timer", eventType: "stop", timestamp: at(10) }, { event: "timer", eventType: "start", timestamp: at(20) }];
    expect(distanceSplits(records, 1000, events)[0]).toMatchObject({ seconds: 52 });
  });
  it("preserves a brief HR spike in bucket extrema and reports the sample change", () => {
    const records = Array.from({ length: 100 }, (_, i) => ({ timestamp: at(i), heartRate: i === 10 ? 190 : 140 }));
    const buckets = summarizeBuckets(records, 2, 0) as Array<{ heartRate: { max: number } }>;
    expect(buckets[0]!.heartRate.max).toBe(190);
    expect(heartRateChanges(records, 0)).toHaveLength(2);
    expect(targetHeartRate(records, 0, 0, 180)).toMatchObject({ firstReachedSeconds: 10 });
  });

  it("filters ±1 m altitude noise with hysteresis while counting real climbs", () => {
    const withAlt = (alts: number[]) =>
      alts.map((altitude, index) => ({ timestamp: at(index * 10), distance: index * 100, altitude }));

    const noise = distanceSplits(withAlt([100, 101, 100, 101]), 1000);
    expect(noise[0]!.ascentMeters).toBeUndefined();

    // A 1 m dip stays inside the 2 m hysteresis band, so net ascent from 100 -> 108 is 8 m.
    const smallDip = distanceSplits(withAlt([100, 105, 104, 108]), 1000);
    expect(smallDip[0]!.ascentMeters).toBe(8);

    // A 2 m dip reaches ASCENT_HYSTERESIS_METERS and resets the reference before the next climb (5 + 5 = 10 m).
    const fullDip = distanceSplits(withAlt([100, 105, 103, 108]), 1000);
    expect(fullDip[0]!.ascentMeters).toBe(10);
  });

  it("rejects archives with more than 10 FIT files or unpacked size over 32 MiB", () => {
    const manyFiles = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [`part_${index}.fit`, new Uint8Array([1, 2, 3])]),
    );
    expect(() => unzipActivity(zipSync(manyFiles))).toThrow(/unpacked safety limit/);

    const oversized = zipSync({ "huge.fit": new Uint8Array(32 * 1024 * 1024 + 1) }, { level: 1 });
    expect(() => unzipActivity(oversized)).toThrow(/unpacked safety limit/);
  });

  it("omits recordBuckets when window fits maxRecords and caps recordBuckets at 40 when downsampled", () => {
    const start = new Date("2026-11-01T08:00:00Z");
    const mesgNum = Profile.MesgNum as Record<"FILE_ID" | "RECORD" | "LAP" | "SESSION" | "ACTIVITY", number>;
    const encoder = new Encoder();
    const write = <T extends object>(num: number, mesg: T) => encoder.onMesg(num, mesg);
    write(mesgNum.FILE_ID, { type: "activity", manufacturer: "development", product: 1, timeCreated: start });
    for (let second = 0; second < 1000; second++) {
      write(mesgNum.RECORD, { timestamp: new Date(start.getTime() + second * 1000), heartRate: 140 + (second % 20), distance: second * 3 });
    }
    const totals = { startTime: start, totalElapsedTime: 1000, totalTimerTime: 1000, totalDistance: 3000 };
    write(mesgNum.LAP, { timestamp: new Date(start.getTime() + 1000 * 1000), ...totals });
    write(mesgNum.SESSION, { timestamp: new Date(start.getTime() + 1000 * 1000), sport: "running", avgHeartRate: 150, ...totals });
    write(mesgNum.ACTIVITY, { timestamp: new Date(start.getTime() + 1000 * 1000), numSessions: 1, totalTimerTime: 1000 });
    const fitBytes = encoder.close();

    const full = decodeFit("run.fit", fitBytes, { includeRecords: true, maxRecords: 1000, splitDistance: 1000 });
    expect(full.records?.rows).toHaveLength(1000);
    expect(full.recordBuckets).toBeUndefined();

    const sampled = decodeFit("run.fit", fitBytes, { includeRecords: true, maxRecords: 500, splitDistance: 1000 });
    expect(sampled.records?.rows).toHaveLength(500);
    expect(sampled.recordBuckets).toHaveLength(MAX_RECORD_BUCKETS);
    expect(sampled.recordBuckets!.length).toBeLessThanOrEqual(40);
  });
});

describe("summaries", () => {
  it("flattens a night of sleep", () => {
    const row = summarizeSleep({
      calendarDate: "2026-01-10",
      sleepTimeSeconds: 27000,
      sleepScores: { overall: { value: 80, qualifierKey: "GOOD" } },
      sleepNeed: { actual: 480 },
    });
    expect(row).toMatchObject({ calendarDate: "2026-01-10", sleepScore: 80, sleepScoreQualifier: "GOOD", sleepNeedMinutes: 480 });
  });

  it("averages per ISO week, skipping timestamps and missing values", () => {
    const rows = [
      { calendarDate: "2026-11-01", restingHeartRate: 50, sleepStartLocal: 1768001400000 }, // Sunday
      { calendarDate: "2026-11-02", restingHeartRate: 52, sleepStartLocal: 1768001400000 }, // Monday
      { calendarDate: "2026-11-03", restingHeartRate: 54 },
      { calendarDate: "2026-11-04" },
    ];
    expect(aggregate(rows, "week")).toEqual([
      { weekStarting: "2026-10-26", days: 1, restingHeartRate: 50 },
      { weekStarting: "2026-11-02", days: 3, restingHeartRate: 53, samplesPerField: { restingHeartRate: 2 } },
    ]);
    expect(aggregate(rows, "month")).toEqual([{ month: "2026-11", days: 4, restingHeartRate: 52, samplesPerField: { restingHeartRate: 3 } }]);
  });

  it("sorts out-of-order dates chronologically and emits totals only when requested", () => {
    const unordered = [
      { calendarDate: "2026-03-02", steps: 3000 },
      { calendarDate: "2026-01-15", steps: 1000 },
      { calendarDate: "2026-01-16", steps: 2000 },
      { calendarDate: "2026-02-10", steps: 4000 },
    ];
    const withoutTotals = aggregate(unordered, "month");
    expect(withoutTotals).toEqual([
      { month: "2026-01", days: 2, steps: 1500 },
      { month: "2026-02", days: 1, steps: 4000 },
      { month: "2026-03", days: 1, steps: 3000 },
    ]);
    expect(withoutTotals.every((row) => !("stepsTotal" in row))).toBe(true);

    expect(aggregate(unordered, "month", { totals: ["steps"] })).toEqual([
      { month: "2026-01", days: 2, steps: 1500, stepsTotal: 3000 },
      { month: "2026-02", days: 1, steps: 4000, stepsTotal: 4000 },
      { month: "2026-03", days: 1, steps: 3000, stepsTotal: 3000 },
    ]);
  });
});

describe("activityTotals", () => {
  const activities = [
    { startTimeLocal: "2026-02-03 08:00:00", activityType: "street_running", distance: 10_000, duration: 3000, averageHR: 150 },
    { startTimeLocal: "2026-02-10 08:00:00", activityType: "trail_running", distance: 5000, duration: 3000, averageHR: 140 },
    { startTimeLocal: "2026-02-12 08:00:00", activityType: "strength_training", duration: 1800, movingDuration: 300 },
    { startTimeLocal: "2026-03-01 08:00:00", activityType: "running", distance: 8000, duration: 2400 },
  ];

  it("merges subtypes into sports and adds an all row per period", () => {
    expect(activityTotals(activities, "month")).toEqual([
      expect.objectContaining({ month: "2026-02", sport: "running", activityTypes: ["street_running", "trail_running"], count: 2, distanceKm: 15, durationHours: 1.67, avgHeartRate: 145 }),
      expect.objectContaining({ month: "2026-02", sport: "strength_training", count: 1, durationHours: 0.5, movingHours: 0.08 }),
      expect.objectContaining({ month: "2026-02", sport: "all", count: 3, distanceKm: 15 }),
      expect.objectContaining({ month: "2026-03", sport: "running", count: 1, distanceKm: 8 }),
      expect.objectContaining({ month: "2026-03", sport: "all", count: 1, distanceKm: 8 }),
    ]);
    expect(activityTotals(activities, "month")[3]).not.toHaveProperty("activityTypes");
  });

  it("labels weeks with their start and end", () => {
    expect(activityTotals(activities.slice(0, 1), "week")[0]).toMatchObject({ weekStarting: "2026-02-02", weekEnding: "2026-02-08" });
  });

  it("totals the whole range without a period key", () => {
    const rows = activityTotals(activities, "total");
    expect(rows.find((row) => row.sport === "all")).toMatchObject({ count: 4, distanceKm: 23 });
    expect(rows.every((row) => !("month" in row) && !("weekStarting" in row))).toBe(true);
  });

  it("maps activity types to sport families", () => {
    expect(
      [
        "treadmill_running",
        "virtual_run",
        "ultra_run",
        "road_biking",
        "cyclocross",
        "e_bike_mountain",
        "cross_country_skiing_ws",
        "resort_skiing_snowboarding",
        "lap_swimming",
        "kayaking_v2",
        "other",
      ].map(sportOf),
    ).toEqual([
      "running",
      "running",
      "running",
      "cycling",
      "cycling",
      "cycling",
      "cross_country_skiing",
      "skiing",
      "swimming",
      "kayaking",
      "other",
    ]);
  });
});
