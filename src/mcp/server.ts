import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { GarminClient } from "../garmin/client";
import { today } from "../garmin/dates";
import type { ToolContext } from "./context";
import { registerActivityTools } from "./tools/activities";
import { registerBodyTools } from "./tools/body";
import { registerDailyTools } from "./tools/daily";
import { registerProfileTools } from "./tools/profile";
import { registerSleepTools } from "./tools/sleep";
import { registerPerformanceTools } from "./tools/performance";

export const SERVER_INFO = { name: "garmin-mcp", title: "Garmin Connect", version: "0.1.0" } as const;

function safeTimeZone(tz: string | undefined): string {
  const candidate = tz || "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

function instructions(date: string, timeZone: string): string {
  const weekday = new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  return `Read-only access to the user's own Garmin Connect data through Garmin's official Personal API.

Today is ${weekday} ${date} (${timeZone}); today's data is partial until the day ends and the watch syncs. Dates are YYYY-MM-DD in the user's local calendar; when omitted, tools use today. Sleep and overnight HRV belong to the wake-up date, so Friday night's sleep is Saturday's record. "This week" is ambiguous: say which days you used.

Choosing tools:
- One day at a glance: garmin_get_daily_summary, then garmin_get_sleep and garmin_get_hrv for recovery. For intra-day heart rate or Body Battery intervals, use chunks on garmin_get_heart_rate or garmin_get_body_battery.
- Trends: garmin_get_daily_summaries, garmin_get_sleep_history, garmin_get_hrv_history, garmin_get_steps, garmin_get_stress, garmin_get_body_battery. Long ranges are split into the windows Garmin allows automatically. For months or a year, use period=week or period=month on garmin_get_daily_summaries, garmin_get_sleep_history, garmin_get_hrv_history, garmin_get_weigh_ins and garmin_get_vo2_max, and groupBy on garmin_search_activities for distance or time totals; don't add up rows yourself.
- Training: call garmin_get_activity_types to look up Garmin sport and subtype keys before filtering garmin_search_activities, garmin_get_activity for the summary and splits, garmin_get_activity_fit for laps and the sampled timeline. Use recordBuckets and heartRateChanges for extrema; sampled rows can miss brief spikes. For detail use startSeconds/endSeconds. Split times are approximate if timer events are missing. GPS coordinates are excluded by default across activity tools (garmin_search_activities, garmin_get_activity, garmin_get_activity_fit) unless includeLocations is true. For HR response, targetHeartRate returns only first recorded crossing and does not establish physiological lag.

Units are metric unless noted: distance in metres, duration in seconds, speed in m/s, weight in kilograms. Timestamps are ISO 8601: fields ending in GMT are UTC; fields ending in Local are wall-clock time in the watch's time zone at that moment, which changes when the user travels. Bulky sample arrays are left out unless a tool's includeSamples/includeReadings/includeRecords option is set. Check samplesPerField and INCOMPLETE warnings; missing data is not zero and partial totals are not complete. HRV status relates to Garmin's weekly baseline, not necessarily last night alone. For VO2 max use garmin_get_vo2_max if Garmin returns data. Training readiness, race predictions, gear, courses and workout uploads are not exposed by this server; do not invent these values.`;
}

/** Build a fresh server per request (the handler is stateless). */
export function createServer(env: Env): McpServer {
  const timeZone = safeTimeZone(env.TIMEZONE);
  const currentDate = today(timeZone);
  const ctx: ToolContext = {
    server: new McpServer(SERVER_INFO, { instructions: instructions(currentDate, timeZone) }),
    garmin: new GarminClient({ apiKey: env.GARMIN_API_KEY, region: env.GARMIN_REGION, kv: env.OAUTH_KV }),
    today: currentDate,
  };

  registerDailyTools(ctx);
  registerSleepTools(ctx);
  registerActivityTools(ctx);
  registerBodyTools(ctx);
  registerProfileTools(ctx);
  registerPerformanceTools(ctx);
  registerPrompts(ctx.server);
  return ctx.server;
}

function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "readiness_check",
    {
      title: "Readiness check",
      description: "How recovered am I today, and what kind of training fits?",
      argsSchema: z.object({ date: z.string().optional().describe("Day to assess (YYYY-MM-DD). Defaults to today.") }),
    },
    ({ date }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Assess my readiness to train ${date ? `on ${date}` : "today"}. Use last night's sleep, overnight HRV against my baseline, Body Battery, resting heart rate and stress, compare them with my last 2 weeks, and look at my training load over the last 7 days. Then recommend the kind and intensity of session that fits, and say which signal drives the recommendation.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "training_review",
    {
      title: "Training review",
      description: "Review my recent training: volume, intensity, recovery and trends.",
      argsSchema: z.object({ weeks: z.string().optional().describe("How many weeks to review. Defaults to 4.") }),
    },
    ({ weeks }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Review my last ${weeks || "4"} weeks of training. Summarise weekly volume per sport (distance, time, sessions), intensity (heart rate, training effect, load), long sessions and key workouts, and how sleep and HRV evolved alongside. Point out risky ramps, missing recovery and what is going well.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "activity_deep_dive",
    {
      title: "Activity deep dive",
      description: "Detailed analysis of one activity: pacing splits, cardiac drift, HR zones, laps and elevation.",
      argsSchema: z.object({
        activityId: z.string().optional().describe("Garmin activity ID. If omitted, inspect the most recent matching activity."),
        sport: z.string().optional().describe("Optional sport filter if activityId is omitted."),
      }),
    },
    ({ activityId, sport }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: activityId
              ? `Do a deep dive on Garmin activity ${activityId}. Fetch its summary with garmin_get_activity and decode its FIT file with garmin_get_activity_fit (with includeRecords=true). Examine pacing/distance splits, cardiac drift (HR vs pace/power across the session), HR zones, lap breakdown and elevation.`
              : `Find my most recent ${sport ? `${sport} ` : ""}activity with garmin_search_activities, then do a deep dive using garmin_get_activity and garmin_get_activity_fit (with includeRecords=true). Examine pacing/distance splits, cardiac drift (HR vs pace/power across the session), HR zones, lap breakdown and elevation.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "fitness_trends",
    {
      title: "Fitness trends",
      description: "Multi-month review of VO2 max, Fitness Age, resting HR, HRV, sleep and body composition.",
      argsSchema: z.object({
        months: z.string().optional().describe("How many months to review. Defaults to 3."),
      }),
    },
    ({ months }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Review my fitness trends over the last ${months || "3"} months. Check VO2 max (garmin_get_vo2_max), Fitness Age (garmin_get_fitness_age), resting heart rate (garmin_get_daily_summaries), HRV (garmin_get_hrv_history), sleep (garmin_get_sleep_history) and weight/body composition (garmin_get_weigh_ins), using weekly or monthly period aggregation where helpful. Highlight the direction of each signal, correlations between training/recovery and any gaps in data.`,
          },
        },
      ],
    }),
  );
}
