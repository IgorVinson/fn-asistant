import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG } from "../config.js";
import { checkAvailabilityNew } from "../utils/isEligibleForApplication.js";
import { computeFreeBlocks } from "../utils/availability/getAvailableBlocks.js";

const at = time => new Date(`2026-12-17T${time}:00`);
const HOUR = 3600000;
const title = "Dispatch for Edgeboot down - NOC Ticket 7240025";

// WM booking: start any time 2-6 PM, 4h labor. Old behaviour blocked 2-10 PM.
const wm = {
  start: at("14:00"), end: at("22:00"), summary: `🔧 ${title}  (WM)`,
  flexible: { earliestStart: at("14:00"), latestStart: at("18:00"), laborMs: 4 * HOUR },
};
const calendar = { start: at("14:00"), end: at("18:00"), summary: title };
const order = {
  id: "7055613108", platform: "WorkMarket", company: "Granite Telecommunications",
  title: "p2 IW to reconfigure modem", hourlyRate: 65, estLaborHours: 4, distance: 56.1,
  isRequestedWindow: false, time: { start: "2026-12-17T10:00", end: "2026-12-17T14:00" },
};

async function check(busy, overrides = {}) {
  const saved = { TIME: CONFIG.TIME, IS_COUNTER_DAYS: CONFIG.IS_COUNTER_DAYS, STRATEGY: CONFIG.STRATEGY };
  try {
    CONFIG.TIME = { ...CONFIG.TIME, WORK_START_TIME: "9:00", WORK_END_TIME: "20:00",
      BUFFER_MINUTES: 0, ARRIVAL_WINDOW_AFTER_JOB_MINUTES: 60, LATEST_COUNTER_START_TIME: "15:00" };
    CONFIG.STRATEGY = { ...CONFIG.STRATEGY, ENABLED: false };
    CONFIG.IS_COUNTER_DAYS = false;
    const free = computeFreeBlocks({ startDate: new Date(2026, 11, 17), daysToCheck: 4, busyBlocks: busy,
      workStartMinutes: 540, workEndMinutes: 1200, bufferMinutes: 0 });
    return await checkAvailabilityNew({ ...order, ...overrides }, async () => ({ free, busy }));
  } finally { Object.assign(CONFIG, saved); }
}

test("a booked 2-6 PM window moves to 4 PM so the 10 AM job fits", async () => {
  const result = await check([calendar, wm]);
  assert.equal(result.fitDecision.action, "APPLY");
  assert.match(result.scheduleNote, /Edgeboot.*between 3:07 PM and 4:00 PM/);
});

test("the same booking with a fixed start still rejects", async () => {
  const { flexible, ...fixed } = wm;
  assert.equal((await check([calendar, fixed])).fitDecision.action, "NO_FIT");
});

test("a job too long to finish before the latest start still rejects", async () => {
  assert.equal((await check([calendar, wm], { estLaborHours: 5 })).fitDecision.action, "NO_FIT");
});

test("a start time the user already chose in the calendar is respected", async () => {
  const moved = hour => ({ ...calendar, start: at(`${hour}:00`), end: at(`${hour + 4}:00`) });
  assert.equal((await check([moved(15), wm])).fitDecision.action, "NO_FIT");
  assert.equal((await check([moved(16), wm])).fitDecision.action, "APPLY");
});

test("a window job is never moved onto, or right up against, another booking", async () => {
  const at19 = { start: at("19:00"), end: at("20:00"), summary: "Other" };
  const at20 = { start: at("20:00"), end: at("21:00"), summary: "Other" };
  assert.equal((await check([calendar, wm, at19])).fitDecision.action, "NO_FIT");
  assert.equal((await check([calendar, wm, at20])).fitDecision.action, "NO_FIT");
});

test("two window jobs cannot be stacked on each other to make room", async () => {
  const second = { ...wm, summary: "🔧 Second job (WM)" };
  assert.equal((await check([wm, second])).fitDecision.action, "NO_FIT");
});

test("no note when the job fits without moving anything", async () => {
  const result = await check([calendar, wm], { estLaborHours: 2 });
  assert.equal(result.fitDecision.action, "APPLY");
  assert.equal(result.scheduleNote, undefined);
});
