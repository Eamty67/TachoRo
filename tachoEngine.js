// TachoRO calculation engine. All durations use epoch milliseconds (UTC-safe).
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ordered = items => [...(Array.isArray(items) ? items : [])]
  .filter(x => Number.isFinite(x?.start))
  .sort((a, b) => a.start - b.start);
const endAt = (item, now) => Number.isFinite(item.end) ? item.end : now;
export const overlapDuration = (items, type, from, to, now = to) =>
  ordered(items).reduce((sum, item) => item.type === type
    ? sum + Math.max(0, Math.min(endAt(item, now), to) - Math.max(item.start, from))
    : sum, 0);

// EU break rule: either one uninterrupted 45-minute break, or 15 minutes
// followed later by an uninterrupted break of at least 30 minutes.
export function drivingTimeSinceBreak(items, now) {
  let driving = 0;
  let firstPart15 = false;
  for (const item of ordered(items)) {
    const end = endAt(item, now);
    const duration = Math.max(0, end - item.start);
    if (item.type === 'drive') {
      driving += duration;
      continue;
    }
    if (item.type !== 'rest') continue;
    if (duration >= 45 * 60000) {
      driving = 0;
      firstPart15 = false;
    } else if (duration >= 30 * 60000 && firstPart15) {
      driving = 0;
      firstPart15 = false;
    } else if (duration >= 15 * 60000 && !firstPart15) {
      firstPart15 = true;
    }
  }
  return driving;
}

// Split a driving period at local midnight; never attribute the whole
// overnight interval to the day on which it began.
export function drivingByLocalDay(items, now, dayStart) {
  const totals = new Map();
  for (const item of ordered(items)) {
    if (item.type !== 'drive') continue;
    const end = endAt(item, now);
    let cursor = item.start;
    while (cursor < end) {
      const day = dayStart(cursor);
      const next = day + DAY;
      const partEnd = Math.min(end, next);
      totals.set(day, (totals.get(day) || 0) + Math.max(0, partEnd - cursor));
      cursor = partEnd;
    }
  }
  return totals;
}

// A new daily driving period begins when a qualifying daily rest (>=9h)
// finishes. This avoids treating midnight as a legal daily-reset boundary.
export function currentDailyDriving(items, now) {
  const all = ordered(items);
  const lastDailyRestEnd = all.reduce((latest, item) => {
    if (item.type !== 'rest' || !Number.isFinite(item.end)) return latest;
    return item.end - item.start >= 9 * HOUR ? Math.max(latest, item.end) : latest;
  }, -Infinity);
  const from = Number.isFinite(lastDailyRestEnd) ? lastDailyRestEnd : (all[0]?.start ?? now);
  return overlapDuration(all, 'drive', from, now, now);
}

export function extendedDailyPeriodsThisWeek(items, now, weekStart) {
  const all = ordered(items);
  const week = weekStart(now);
  const dailyRestEnds = all
    .filter(x => x.type === 'rest' && Number.isFinite(x.end) && x.end - x.start >= 9 * HOUR)
    .map(x => x.end).sort((a, b) => a - b);
  const cycleStarts = [all[0]?.start ?? now, ...dailyRestEnds.filter(t => t <= now)];
  const unique = [...new Set(cycleStarts)].sort((a, b) => a - b);
  let count = 0;
  for (let i = 0; i < unique.length; i++) {
    const from = unique[i];
    const to = unique[i + 1] ?? now;
    if (from < week || from > now) continue;
    const total = overlapDuration(all, 'drive', from, to, now);
    if (total > 9 * HOUR) count++;
  }
  return count;
}

export function calculateDrivingStats(items, now, dayStart, weekStart) {
  const week = weekStart(now);
  return {
    today: overlapDuration(items, 'drive', dayStart(now), now, now),
    week: overlapDuration(items, 'drive', week, now, now),
    fortnight: overlapDuration(items, 'drive', week - 7 * DAY, now, now),
    sinceBreak: drivingTimeSinceBreak(items, now),
    currentDaily: currentDailyDriving(items, now),
    extendedPeriodsThisWeek: extendedDailyPeriodsThisWeek(items, now, weekStart)
  };
}

// EU working-time break rule: driving plus other work, excluding availability.
// A qualifying break of at least 15 minutes resets the consecutive-work clock.
export function workingTimeSinceBreak(items, now) {
  let working = 0;
  for (const item of ordered(items)) {
    const end = endAt(item, now);
    const duration = Math.max(0, end - item.start);
    if (item.type === 'rest' && duration >= 15 * 60000) working = 0;
    else if (item.type === 'drive' || item.type === 'work') working += duration;
  }
  return working;
}
