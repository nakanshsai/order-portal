/** Works out which day an order is delivered, from the cut-off time and delivery days in Settings. */

/** The date and time now in the business's time zone, as 2026-01-31 and 14:05. */
export function clock(timeZone, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

export const addDays = (day, count) => new Date(Date.parse(`${day}T00:00:00Z`) + count * 86_400_000).toISOString().slice(0, 10);
export const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && addDays(value, 0) === value;
export const isDeliveryDay = (day, { deliveryDays }) => deliveryDays.includes(new Date(`${day}T00:00:00Z`).getUTCDay());

/** The first delivery day after `day`. */
export function nextDelivery(day, values) {
  let next = addDays(day, 1);
  while (!isDeliveryDay(next, values)) next = addDays(next, 1);
  return next;
}

/** When a shop's order placed now is delivered. `late` means today's cut-off has passed. */
export function shopDelivery(values, shopCutoff, now) {
  const { day, time } = clock(values.timeZone, now);
  const cutoff = shopCutoff || values.orderCutoff;
  const late = Boolean(cutoff) && time >= cutoff;
  const next = nextDelivery(day, values);
  return { date: late ? nextDelivery(next, values) : next, cutoff, late, closed: late && values.afterCutoff === 'closed' };
}

/** 14:05 as 2:05 pm. */
export function sayTime(time) {
  const [hour, minute] = time.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`;
}
export const sayDate = (day) => new Date(`${day}T00:00:00Z`)
  .toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
