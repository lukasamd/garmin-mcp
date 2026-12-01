import { z } from "zod";
import { dateRange, fetchInWindows, READ_ONLY, resolveRange, type ToolContext } from "../context";
import { aggregate } from "../summaries";
import { error, jsonResult, safely } from "../result";

/** Read-only endpoints in Garmin's official Personal API client. */
export function registerPerformanceTools({ server, garmin, today }: ToolContext) {
  server.registerTool(
    "garmin_get_vo2_max",
    {
      title: "Get VO2 max",
      description:
        "Garmin's daily VO2 max estimates for a date range. Data and sport availability depend on Garmin and the device. This returns Garmin's response; missing days do not imply zero.",
      inputSchema: z.object({
        ...dateRange,
        sport: z
          .string()
          .min(1)
          .max(40)
          .optional()
          .describe("Optional Garmin sport filter (e.g. running, cycling); omit to request all available sports."),
        period: z
          .enum(["day", "week", "month"])
          .default("day")
          .describe("Aggregate VO2 max by sport per week or month, or return Garmin's daily records."),
      }),
      annotations: { title: "Get VO2 max", ...READ_ONLY },
    },
    ({ startDate, endDate, sport, period }) =>
      safely(async () => {
        const range = resolveRange(today, { startDate, endDate }, { defaultDays: 28 });
        if ("error" in range) return error(range.error);
        const records = await fetchInWindows<Record<string, unknown>>(range.start, range.end, 28, (from, to) =>
          garmin.getJson<Record<string, unknown>[]>(`/metrics-service/metrics/maxmet/daily/${from}/${to}`, { sport }),
        );
        if (period === "day") return jsonResult(records, { note: `Requested ${range.start} to ${range.end}; missing days do not imply zero.` });
        const bySport = new Map<string, Record<string, unknown>[]>();
        const addEntry = (sportName: string, entry: Record<string, unknown>): boolean => {
          const measurement = entry.vo2MaxPreciseValue ?? entry.vo2MaxValue ?? entry.vo2Max;
          if (typeof measurement !== "number" || typeof entry.calendarDate !== "string") return false;
          const rows = bySport.get(sportName) ?? [];
          rows.push({ calendarDate: entry.calendarDate, vo2Max: measurement });
          bySport.set(sportName, rows);
          return true;
        };
        for (const record of records) {
          if (addEntry(typeof record.sport === "string" ? record.sport : "generic", record)) continue;
          for (const [key, value] of Object.entries(record)) {
            if (!value || typeof value !== "object" || Array.isArray(value)) continue;
            const entry = value as Record<string, unknown>;
            addEntry(typeof entry.sport === "string" ? entry.sport : key, entry);
          }
        }
        const rows = [...bySport].flatMap(([name, values]) =>
          aggregate(values, period, { countKey: "measurements", extremes: ["vo2Max"] }).map((row) => ({ ...row, sport: name })),
        );
        return jsonResult(rows, {
          note: `Requested ${range.start} to ${range.end}; only returned measurements are averaged. Missing days do not imply zero.`,
        });
      }, "garmin_get_vo2_max"),
  );

  server.registerTool(
    "garmin_get_activity_types",
    {
      title: "List activity types",
      description: "List Garmin activity types and their identifiers, useful for selecting an activity search filter.",
      inputSchema: z.object({}),
      annotations: { title: "List activity types", ...READ_ONLY },
    },
    () => safely(async () => jsonResult(await garmin.getJson("/activity-service/activity/activityTypes/simple")), "garmin_get_activity_types"),
  );
}
