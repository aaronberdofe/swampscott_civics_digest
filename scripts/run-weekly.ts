import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backfillHistory, DIGEST_DIR } from "../server/digest.ts";
import {
  executeWeeklyPipeline,
  getZonedNow,
  loadSchedule,
  resolveBaseUrl,
  writeRssFile,
} from "../server/distribution.ts";

function setGithubOutput(key: string, value: string): void {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  fs.appendFileSync(outPath, `${key}=${value}\n`, "utf-8");
}

function appendStepSummary(markdown: string): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, `${markdown.trimEnd()}\n`, "utf-8");
}

function getArgValue(args: string[], prefix: string): string | undefined {
  const exact = args.find((a) => a.startsWith(`${prefix}=`));
  if (exact) return exact.slice(prefix.length + 1).trim() || undefined;
  const idx = args.indexOf(prefix);
  if (idx !== -1 && idx + 1 < args.length && !args[idx + 1].startsWith("--")) {
    return args[idx + 1].trim() || undefined;
  }
  return undefined;
}

function previousIsoDate(isoDate: string): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function evaluateFridayScheduleGate(params: {
  etNow: { isoDate: string; weekday: number; hour: number; minute: number; tzShort: string };
  schedule: { dayOfWeek: number; hour: number; minute: number; lastScheduledDate: string | null };
  digestExistsForDate: (isoDate: string) => boolean;
}): { shouldRun: boolean; targetDate?: string; reason?: string } {
  const { etNow, schedule, digestExistsForDate } = params;
  const hh = String(etNow.hour).padStart(2, "0");
  const mm = String(etNow.minute).padStart(2, "0");
  const targetHh = String(schedule.hour).padStart(2, "0");
  const targetMm = String(schedule.minute).padStart(2, "0");
  const spilloverWeekday = (schedule.dayOfWeek + 1) % 7;

  let scheduledFridayDate: string;
  if (etNow.weekday === schedule.dayOfWeek) {
    if (
      etNow.hour < schedule.hour ||
      (etNow.hour === schedule.hour && etNow.minute < schedule.minute)
    ) {
      return {
        shouldRun: false,
        reason: `Skipping scheduled run: current ET time is ${hh}:${mm} ${etNow.tzShort} (waiting until ${targetHh}:${targetMm} ET).`,
      };
    }
    scheduledFridayDate = etNow.isoDate;
  } else if (etNow.weekday === spilloverWeekday) {
    // Handle extreme GitHub Actions cron delays (>18h) pushing Friday's job past midnight ET
    scheduledFridayDate = previousIsoDate(etNow.isoDate);
  } else {
    return {
      shouldRun: false,
      reason: `Skipping scheduled run: ET day is ${etNow.isoDate} (weekday=${etNow.weekday}), not Friday. To run manually on another day, use Actions -> Run workflow.`,
    };
  }

  if (
    schedule.lastScheduledDate === scheduledFridayDate ||
    digestExistsForDate(scheduledFridayDate)
  ) {
    return {
      shouldRun: false,
      reason: `Skipping scheduled run: already completed for ${scheduledFridayDate}.`,
    };
  }
  return { shouldRun: true, targetDate: scheduledFridayDate };
}

async function main() {
  const args = process.argv.slice(2);
  const checkFridayEt = args.includes("--check-friday-et");
  const force = args.includes("--force");
  const skipEmail = args.includes("--skip-email");
  const rssOnly = args.includes("--rss-only");
  const backfillOnly = args.includes("--backfill");
  const dateOverride = getArgValue(args, "--date");
  const baseUrl = resolveBaseUrl();

  if (rssOnly) {
    writeRssFile(baseUrl);
    console.log(`Updated digests/rss.xml with base URL ${baseUrl}`);
    setGithubOutput("ran", "true");
    return;
  }

  const logs: string[] = [];
  const logPush = (line: string) => {
    logs.push(line);
    console.log(line);
  };
  const liveLogs = new Proxy(logs, {
    get(target, prop, receiver) {
      if (prop === "push") {
        return (...items: string[]) => {
          for (const item of items) console.log(item);
          return Array.prototype.push.apply(target, items);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  if (backfillOnly) {
    const lookbackDays = Number(getArgValue(args, "--lookback-days") || 365);
    const recentWeeks = Number(getArgValue(args, "--recent-weeks") || 8);
    logPush(
      `Starting historical backfill (lookbackDays=${lookbackDays}, recentWeeks=${recentWeeks})...`
    );
    const res = await backfillHistory(
      {
        endDate: dateOverride,
        lookbackDays,
        recentWeeks,
      },
      liveLogs
    );
    writeRssFile(baseUrl);
    console.log(
      `Backfill finished: ${res.generatedCount} generated, ${res.skippedCount} skipped, +${res.totalAddedVotes} votes.`
    );
    setGithubOutput("ran", "true");
    return;
  }

  const schedule = loadSchedule();
  const etNow = getZonedNow(schedule.timezone);
  let scheduledDateTag = etNow.isoDate;

  if (checkFridayEt && !force) {
    const gate = evaluateFridayScheduleGate({
      etNow,
      schedule,
      digestExistsForDate: (isoDate) =>
        fs.existsSync(path.join(DIGEST_DIR, `${isoDate}.md`)),
    });
    if (!gate.shouldRun) {
      console.log(gate.reason);
      appendStepSummary(`### Scheduled Digest Skipped\n- ${gate.reason}`);
      setGithubOutput("ran", "false");
      return;
    }
    if (gate.targetDate) {
      scheduledDateTag = gate.targetDate;
    }
  }

  const targetDate = dateOverride || scheduledDateTag;
  const result = await executeWeeklyPipeline({
    dateOverride: targetDate,
    baseUrl,
    scheduledDateTag,
    skipEmail,
    logs: liveLogs,
  });

  console.log(
    `Done: ${result.outFile} | rssUpdated=${result.rssUpdated} | emailSent=${result.emailSent}`
  );
  if (result.emailError) {
    console.warn(`Email notice: ${result.emailError}`);
  }
  appendStepSummary(
    `### Weekly Digest Published\n- File: \`${result.outFile}\`\n- RSS updated: \`${result.rssUpdated}\`\n- Email sent: \`${result.emailSent}\``
  );
  setGithubOutput("ran", "true");
  setGithubOutput("out_file", result.outFile);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("Weekly runner failed:", err);
    process.exit(1);
  });
}
