/** One field of a five-field cron schedule, as the bridge accepts it. */
const CRON_FIELD = /^[0-9A-Za-z*,/-]{1,64}$/;

const DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Why a schedule would be refused, or null when it is usable. */
export function cronScheduleError(schedule: string) {
  const fields = schedule.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5)
    return "Use five fields: minute, hour, day of month, month and day of week.";
  if (!fields.every((field) => CRON_FIELD.test(field)))
    return "Use only digits, names, *, commas, slashes and hyphens in the schedule.";
  return null;
}

/** True when cron would read a % in the command as the start of its input. */
export function hasUnescapedPercent(command: string) {
  return /(^|[^\\])%/.test(command);
}

function number(field: string, maximum: number) {
  if (!/^\d{1,2}$/.test(field)) return null;
  const value = Number(field);
  return value <= maximum ? value : null;
}

function step(field: string) {
  const match = /^\*\/(\d{1,2})$/.exec(field);
  return match ? Number(match[1]) : null;
}

function weekday(field: string) {
  const named = DAY_NAMES.indexOf(field.toLowerCase());
  if (named >= 0) return named;
  const value = number(field, 7);
  return value === null ? null : value % 7;
}

function clock(hour: number, minute: number) {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * A plain-language description of common schedules ("Every 5 minutes",
 * "Daily at 03:00"), or null when the schedule is better read as written.
 * Times are in the server's time zone, as cron uses them.
 */
export function describeSchedule(schedule: string) {
  const fields = schedule.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, day, month, dayOfWeek] = fields;
  if (month !== "*") return null;
  const everyDay = day === "*" && dayOfWeek === "*";
  if (everyDay && hour === "*") {
    const minutes = minute === "*" ? 1 : step(minute);
    if (minutes)
      return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
    const at = number(minute, 59);
    if (at === null) return null;
    return at === 0 ? "Every hour" : `Every hour at minute ${at}`;
  }
  const at = number(minute, 59);
  if (at === null) return null;
  const hours = step(hour);
  if (everyDay && hours)
    return hours === 1
      ? `Every hour at minute ${at}`
      : `Every ${hours} hours at minute ${at}`;
  const hourOfDay = number(hour, 23);
  if (hourOfDay === null) return null;
  const time = clock(hourOfDay, at);
  if (everyDay) return `Daily at ${time}`;
  if (day === "*") {
    if (/^(1-5|mon-fri)$/i.test(dayOfWeek)) return `Weekdays at ${time}`;
    const index = weekday(dayOfWeek);
    return index === null ? null : `Every ${DAYS[index]} at ${time}`;
  }
  if (dayOfWeek !== "*") return null;
  const date = number(day, 31);
  return date ? `Monthly on day ${date} at ${time}` : null;
}
