import { getOptivumTimetable } from "@/actions/getOptivumTimetable";
import { env } from "@/env";
import { getTimetableBaseUrl, joinDataSourcePath } from "@/lib/dataSource";
import {
  planChanges,
  planGrid,
  type PlanChange,
  type PlanGrid,
} from "@/lib/planDiff";
import {
  changesEmbed,
  summarizeChanges,
  type ChangedPlan,
} from "@/lib/planWatch";
import type { OptivumTimetable } from "@/types/optivum";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const snapshotPath = () =>
  env.PLAN_SNAPSHOT_PATH ?? "./data/plan-snapshots.json";

const CONCURRENCY = 3;
const PROBE_FALLBACK = "1";

type Snapshots = Record<string, PlanGrid>;

export interface StoredPlanChanges {
  type: OptivumTimetable["type"];
  value: string;
  title: string;
  changes: PlanChange[];
}

export interface LastChanges {
  detectedAt: string;
  validDate: string | null;
  plans: StoredPlanChanges[];
}

interface SnapshotFile {
  generatedDate: string | null;
  stamp: string | null;
  probe: string;
  grids: Snapshots;
  checkedAt: string | null;
  lastChanges: LastChanges | null;
}

const EMPTY_FILE: SnapshotFile = {
  generatedDate: null,
  stamp: null,
  probe: PROBE_FALLBACK,
  grids: {},
  checkedAt: null,
  lastChanges: null,
};

const probeStamp = async (index: string): Promise<string | null> => {
  const baseUrl = getTimetableBaseUrl();
  if (!baseUrl) return null;

  try {
    const response = await fetch(
      joinDataSourcePath(baseUrl, `plany/o${index}.html`),
      { method: "HEAD", cache: "no-store" },
    );

    return response.ok ? response.headers.get("last-modified") : null;
  } catch {
    return null;
  }
};

const readSnapshots = async (): Promise<SnapshotFile> => {
  try {
    const parsed = JSON.parse(
      await readFile(/*turbopackIgnore: true*/ snapshotPath(), "utf8"),
    ) as Partial<SnapshotFile>;

    if (!parsed.grids) return EMPTY_FILE;

    return {
      generatedDate: parsed.generatedDate ?? null,
      stamp: parsed.stamp ?? null,
      probe: parsed.probe ?? PROBE_FALLBACK,
      grids: parsed.grids,
      checkedAt: parsed.checkedAt ?? null,
      lastChanges: parsed.lastChanges ?? null,
    };
  } catch {
    return EMPTY_FILE;
  }
};

const writeSnapshots = async (file: SnapshotFile) => {
  const payload = JSON.stringify(file);

  await mkdir(dirname(snapshotPath()), { recursive: true });
  await writeFile(/*turbopackIgnore: true*/ snapshotPath(), payload, "utf8");
};

const postToDiscord = async (embed: object) => {
  const webhook = env.DISCORD_WEBHOOK_URL;
  if (!webhook) return;

  const response = await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds: [embed] }),
  });

  if (!response.ok) {
    console.error(
      "Discord webhook failed:",
      response.status,
      await response.text(),
    );
  }
};

const revalidateDeployments = async () => {
  const secret = env.PLAN_WATCH_SECRET;
  if (!secret) return;

  const targets = [
    `http://127.0.0.1:${process.env.PORT ?? 3000}`,
    env.REVALIDATE_URL,
  ].filter((url): url is string => Boolean(url));

  await Promise.all(
    targets.map(async (url) => {
      try {
        const response = await fetch(new URL("/api/revalidate", url), {
          method: "POST",
          headers: { authorization: `Bearer ${secret}` },
        });

        if (!response.ok) {
          console.error(
            "[plan-watch] revalidate failed:",
            url,
            response.status,
          );
        }
      } catch (error) {
        console.error("[plan-watch] revalidate failed:", url, error);
      }
    }),
  );
};

export const runPlanWatch = async () => {
  const stored = await readSnapshots();
  const isFirstRun = Object.keys(stored.grids).length === 0;

  const [probe, stamp] = await Promise.all([
    getOptivumTimetable("class", stored.probe, true),
    probeStamp(stored.probe),
  ]);

  if (!probe.title) {
    return { checked: 0, changed: [], notified: false, skipped: "unreachable" };
  }

  const unchanged = stamp
    ? stamp === stored.stamp
    : probe.generatedDate === stored.generatedDate;

  if (!isFirstRun && unchanged) {
    return { checked: 0, changed: [], notified: false, skipped: "unchanged" };
  }

  const list = probe.list;
  const targets: { type: OptivumTimetable["type"]; value: string }[] = [
    ...list.classes.map((item) => ({
      type: "class" as const,
      value: item.value,
    })),
    ...(list.teachers ?? []).map((item) => ({
      type: "teacher" as const,
      value: item.value,
    })),
    ...(list.rooms ?? []).map((item) => ({
      type: "room" as const,
      value: item.value,
    })),
  ];

  const changed: ChangedPlan[] = [];
  const storedChanges: StoredPlanChanges[] = [];
  const grids: Snapshots = {};

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    await Promise.all(
      targets.slice(i, i + CONCURRENCY).map(async ({ type, value }) => {
        const timetable = await getOptivumTimetable(type, value, true);
        const grid = planGrid(timetable.lessons);

        if (!grid.some((day) => day.some(Boolean))) return;

        grids[timetable.id] = grid;

        const before = stored.grids[timetable.id];
        if (!before) return;

        const summary = summarizeChanges(value, timetable, before, grid);
        if (summary) {
          changed.push(summary);
          storedChanges.push({
            type,
            value,
            title: timetable.title,
            changes: planChanges(before, grid),
          });
        }
      }),
    );
  }

  if (Object.keys(grids).length === 0) {
    return { checked: 0, changed: [], notified: false, skipped: "unreachable" };
  }

  const now = new Date().toISOString();

  await writeSnapshots({
    generatedDate: probe.generatedDate,
    stamp,
    probe: list.classes[0]?.value ?? stored.probe,
    grids,
    checkedAt: now,
    lastChanges:
      storedChanges.length > 0 && !isFirstRun
        ? {
            detectedAt: now,
            validDate: probe.validDate,
            plans: storedChanges,
          }
        : stored.lastChanges,
  });

  await revalidateDeployments();

  const notified =
    changed.length > 0 && !isFirstRun && Boolean(env.DISCORD_WEBHOOK_URL);

  if (notified) {
    await postToDiscord(changesEmbed(changed, probe.validDate));
  }

  return {
    checked: Object.keys(grids).length,
    changed,
    notified,
    skipped: null,
  };
};

export const readPlanWatchState = async () => {
  const { checkedAt, lastChanges, grids } = await readSnapshots();

  return {
    enabled: Boolean(env.DISCORD_WEBHOOK_URL) || Object.keys(grids).length > 0,
    checkedAt,
    lastChanges,
  };
};

const MINUTE = 60_000;

export const startPlanWatchCron = () => {
  const minutes = Number(env.PLAN_WATCH_INTERVAL_MINUTES ?? 0);
  if (!minutes || !env.DISCORD_WEBHOOK_URL || process.env.VERCEL) return;

  const tick = () =>
    void runPlanWatch()
      .then(({ checked, changed, notified, skipped }) => {
        console.warn(
          skipped
            ? `[plan-watch] pominięto przebieg (${skipped})`
            : `[plan-watch] sprawdzono ${checked} planów, zmienionych: ${changed.length}, wysłano: ${notified}`,
        );
      })
      .catch((error: unknown) => {
        console.error("[plan-watch] cron failed:", error);
      });

  setTimeout(tick, MINUTE).unref();
  setInterval(tick, minutes * MINUTE).unref();
};
