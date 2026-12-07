// A time as jq's todate writes it: UTC, to the second or finer.
const UTC_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/;

// A time written as UTC_TIME takes it, in milliseconds since the epoch, or null for anything else.
export const utcTime = (text: unknown): number | null => {
  const parts = typeof text === 'string' ? UTC_TIME.exec(text) : null;
  // Date.parse takes a day past the month's end, which the round trip refuses.
  const time = parts === null ? Number.NaN : Date.parse(text as string);
  return parts === null ||
    Number.isNaN(time) ||
    new Date(time).toISOString().slice(0, 19) !== parts[1]
    ? null
    : time;
};
