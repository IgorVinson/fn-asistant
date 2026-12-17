// Booked jobs with an arrival window (e.g. "start any time 2-6 PM") do not
// occupy the whole window: they occupy only their labor, somewhere inside it.
// These helpers try the earliest and latest placement of such bookings so a new
// job can fit before or after them.

const MAX_FLEXIBLE_BOOKINGS = 4; // 2 placements each => at most 16 scenarios

const normalizeTitle = value =>
  String(value || "")
    .replace(/^\W+/, "")
    .replace(/\(WM\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const isSameDay = (a, b) => a.toDateString() === b.toDateString();

const overlaps = (a, b, gapMs = 0) =>
  a.start.getTime() < b.end.getTime() + gapMs &&
  b.start.getTime() < a.end.getTime() + gapMs;

/**
 * Returns alternative busy lists for `day`, least disruptive first.
 * Each scenario: { busy, placements: [{ title, start, end, earliestStart, latestStart }] }.
 */
export function buildFlexibleScenarios(busyBlocks, day, { workEndMinutes, gapMinutes = 0 }) {
  const dayEnd = new Date(
    day.getFullYear(), day.getMonth(), day.getDate(),
    Math.floor(workEndMinutes / 60), workEndMinutes % 60
  ).getTime();
  const gapMs = gapMinutes * 60 * 1000;

  const replaced = new Set();
  const bookings = [];

  for (const block of busyBlocks) {
    const flex = block.flexible;
    if (!flex || !isSameDay(flex.earliestStart, day)) continue;

    // The same booking usually also exists as a fixed Google Calendar event.
    const title = normalizeTitle(block.summary);
    const copies = busyBlocks.filter(
      other => !other.flexible && title &&
        normalizeTitle(other.summary) === title &&
        isSameDay(other.start, flex.earliestStart)
    );
    const unmoved = copies.filter(
      c => Math.abs(c.start.getTime() - flex.earliestStart.getTime()) < 60 * 1000
    );
    // A copy moved elsewhere in the window is a start time the user has chosen.
    const pinned = unmoved.length === 0
      ? copies.find(c => c.start >= flex.earliestStart && c.start <= flex.latestStart)
      : null;
    if (copies.length > 0 && unmoved.length === 0 && !pinned) continue;

    const earliest = flex.earliestStart.getTime();
    const latest = Math.max(
      earliest,
      Math.min(flex.latestStart.getTime(), dayEnd - flex.laborMs)
    );
    const starts = pinned ? [pinned.start.getTime()] : [...new Set([earliest, latest])];

    replaced.add(block);
    (pinned ? [pinned] : unmoved).forEach(c => replaced.add(c));
    bookings.push(
      starts.map(start => ({
        title: String(block.summary || "Booked job").replace(/^\W+/, "").replace(/\s*\(WM\)\s*$/i, ""),
        start: new Date(start),
        end: new Date(start + flex.laborMs),
        earliestStart: new Date(earliest),
        latestStart: new Date(pinned ? start : latest),
        moved: start !== earliest,
      }))
    );
  }

  if (bookings.length === 0 || bookings.length > MAX_FLEXIBLE_BOOKINGS) return [];

  const fixed = busyBlocks.filter(b => !replaced.has(b));
  const combinations = bookings.reduce(
    (acc, options) => acc.flatMap(combo => options.map(option => [...combo, option])),
    [[]]
  );

  return combinations
    .filter(placements =>
      placements.every((p, i) =>
        // Moving a booking must leave travel time to every other booking.
        fixed.every(b => !overlaps(p, b, p.moved ? gapMs : 0)) &&
        placements.every((q, j) =>
          j <= i || !overlaps(p, q, p.moved || q.moved ? gapMs : 0))
      )
    )
    .sort((a, b) => a.filter(p => p.moved).length - b.filter(p => p.moved).length)
    .map(placements => ({
      placements,
      busy: [
        ...fixed,
        ...placements.map(p => ({ start: p.start, end: p.end, summary: p.title })),
      ],
    }));
}

const formatTime = date =>
  date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** Tells the user when the booked job must start if the new job is won. */
export function describeFlexiblePlacements(placements, newStart, newEnd) {
  return placements
    .filter(p => isSameDay(p.start, newStart))
    .map(p => {
      if (p.start >= newEnd) {
        const from = new Date(Math.max(newEnd.getTime(), p.earliestStart.getTime()));
        return from < p.latestStart
          ? `Start "${p.title}" between ${formatTime(from)} and ${formatTime(p.latestStart)}`
          : `Start "${p.title}" at ${formatTime(p.latestStart)}`;
      }
      return `Start "${p.title}" at ${formatTime(p.start)}, so you finish by ${formatTime(p.end)}`;
    })
    .join("\n");
}
