export function getZonedDayAndHour(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: process.env.MAGPIE_GUARD_TZ || "Asia/Shanghai",
      weekday: "short",
      hour: "2-digit",
      hour12: false,
      hourCycle: "h23",
    }).formatToParts(now);
    const wd = parts.find((p) => p.type === "weekday")?.value || "";
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const day = Object.hasOwn(dayMap, wd) ? dayMap[wd] : now.getDay();
    const h = Number(parts.find((p) => p.type === "hour")?.value);
    const hour = Number.isFinite(h) ? h % 24 : now.getHours();
    return { day, hour };
  } catch {
    return { day: now.getDay(), hour: now.getHours() };
  }
}

export function getBeijingHour(now = new Date()) {
  return getZonedDayAndHour(now).hour;
}

export function isWithinScheduleWindow(scheduleCfg, now = new Date()) {
  if (!scheduleCfg) return true;
  const { day, hour } = getZonedDayAndHour(now);
  if (scheduleCfg.workDaysOnly && (day === 0 || day === 6)) return false;
  if (scheduleCfg.onlyWorkHours) {
    const start = Number(scheduleCfg.workStartHour ?? 8);
    const end = Number(scheduleCfg.workEndHour ?? 22);
    if (start < end && (hour < start || hour >= end)) return false;
    if (start > end && hour < start && hour >= end) return false;
  }
  return true;
}

export function computeNextPatrolTimeMs(
  scheduleCfg,
  lastPatrolAt,
  nowMs = Date.now(),
  { minDelayMs = 15000, overdueDelayMs = 60000, overrideDelayMs = null } = {},
) {
  const intervalMs = Math.max(5, Number(scheduleCfg?.intervalMinutes || 120)) * 60 * 1000;
  let targetMs;
  if (overrideDelayMs !== null && Number.isFinite(Number(overrideDelayMs))) {
    targetMs = nowMs + Math.max(minDelayMs, Number(overrideDelayMs));
  } else {
    const last = lastPatrolAt ? Date.parse(lastPatrolAt) : NaN;
    if (Number.isFinite(last)) {
      const elapsed = nowMs - last;
      targetMs = elapsed >= intervalMs ? nowMs + overdueDelayMs : nowMs + Math.max(minDelayMs, intervalMs - elapsed);
    } else {
      targetMs = nowMs + intervalMs;
    }
  }

  if (isWithinScheduleWindow(scheduleCfg, new Date(targetMs))) {
    return targetMs;
  }

  // Advance in 30-min steps (handles half-hour timezones too) to the start of the next eligible window.
  const stepMs = 30 * 60 * 1000;
  let probe = Math.floor(targetMs / stepMs) * stepMs + stepMs + 5000;
  for (let i = 0; i < 8 * 48; i++) {
    if (isWithinScheduleWindow(scheduleCfg, new Date(probe))) return probe;
    probe += stepMs;
  }
  return nowMs + intervalMs;
}
