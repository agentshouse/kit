const MINUTE = 60_000;
const HALF_HOUR = 30 * MINUTE;

// The fields of a cron line in order: minute, hour, day of the month, month and day of the week, where 7 is Sunday as 0 is.
const FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
const FIELD = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;

function admitted(field: string, [first, last]: readonly [number, number]): Set<number> | null {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const read = FIELD.exec(part);
    if (read === null) return null;
    const from = Number(read[1] ?? first);
    const to = Number(read[2] ?? (read[1] === undefined ? last : from));
    const step = Number(read[3] ?? 1);
    if (step === 0 || from < first || to > last) return null;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

// The first minute after a moment that a cron line names in local time, or Infinity where it names none in the year that follows or cannot be read.
function nextMinute(cron: string, after: number): number {
  const fields = cron.trim().split(/\s+/);
  const [minutes, hours, days, months, weekdays] = FIELDS.map((range, index) => admitted(fields[index] ?? '', range));
  if (!Number.isFinite(after) || fields.length !== FIELDS.length || !minutes || !hours || !days || !months || !weekdays) return Infinity;
  if (weekdays.delete(7)) weekdays.add(0);
  // Where both day fields leave days out, Claude Code runs on a day that either names.
  const either = days.size < 31 && weekdays.size < 7;
  const at = new Date((Math.floor(after / MINUTE) + 1) * MINUTE);
  const end = new Date(at);
  end.setFullYear(end.getFullYear() + 1);
  while (at <= end) {
    const [day, weekday] = [days.has(at.getDate()), weekdays.has(at.getDay())];
    if (!months.has(at.getMonth() + 1) || !(either ? day || weekday : day && weekday)) at.setHours(24, 0, 0, 0);
    else if (!hours.has(at.getHours())) at.setTime(at.getTime() + (60 - at.getMinutes()) * MINUTE);
    else if (!minutes.has(at.getMinutes())) at.setTime(at.getTime() + MINUTE);
    else return at.getTime();
  }
  return Infinity;
}

// When Claude Code next runs a schedule that repeats, or Infinity where the Kit cannot work it out. It waits past the minute the cron line names for a part of the gap to the minute named after it: half of what the schedule's id, eight hexadecimal digits, is of the greatest such number, and at most half an hour. The one line of every five minutes it runs 285 seconds after it last did instead, and since the Kit hears of a run a little late, it takes five seconds less.
export function nextRun(id: string, cron: string, after: number): number {
  if (!/^[0-9a-f]{8}$/.test(id)) return Infinity;
  if (cron.trim() === '*/5 * * * *') return after + 280_000;
  const minute = nextMinute(cron, after);
  if (minute === Infinity) return Infinity;
  const part = parseInt(id, 16) / 2 ** 32 / 2;
  return minute + Math.min(part * (nextMinute(cron, minute) - minute), HALF_HOUR);
}
