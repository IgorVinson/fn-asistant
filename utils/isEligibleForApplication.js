import { CONFIG } from "../config.js";
import logger from "./logger.js";
import { findBlockedKeyword } from "./blockedKeywords.js";
import {
  computeFreeBlocks,
  getAvailableBlocks,
  parseWorkHours,
} from "./availability/getAvailableBlocks.js";
import {
  buildFlexibleScenarios,
  describeFlexiblePlacements,
} from "./availability/flexibleBookings.js";
import { findFitBlock } from "./availability/findFitBlock.js";
import { decideFitAction } from "./availability/decideFitAction.js";
import { classifyAvailabilityError } from "./availability/availabilityError.js";
import {
  AVAILABILITY_LOOKAHEAD_DAYS,
  describeScheduleConflict,
} from "./availability/describeScheduleConflict.js";
import {
  isStrategyEnabled,
  getMinPayThreshold,
  getSameDaySmallEarliestStart,
  getBookingCapacity,
  shouldSkipAdvanceCounter,
  describeAdvanceCounterRejection,
} from "./strategy/leadTimeStrategy.js";

function getWorkOrderLocalDate(workOrder) {
  const startDate = new Date(workOrder.time.start);
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  return formatter.format(startDate);
}

function isGraniteCompany(companyName) {
  return (
    (companyName || "").trim().toLowerCase() === "granite telecommunications"
  );
}

function isBeyondMaxApplicationDistance(distance) {
  const miles = Number(distance);
  return Number.isFinite(miles) &&
    miles > CONFIG.DISTANCE.MAX_APPLICATION_DISTANCE_MILES;
}

function getEtMinutes(dateLike) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    hour: "numeric",
    minute: "numeric",
  });

  const [hours, minutes] = formatter
    .format(new Date(dateLike))
    .split(":")
    .map(Number);

  return hours * 60 + minutes;
}

function evaluateApplicationPolicy(workOrder) {
  const workOrderDate = getWorkOrderLocalDate(workOrder);
  const mode = CONFIG.APPLICATION_MODE || "granite_only";
  const isGranite = isGraniteCompany(workOrder.company);
  const overrideDates = CONFIG.ALLOW_ALL_COMPANIES_ON_DATES || [];
  const isDateOverride = overrideDates.includes(workOrderDate);

  if (mode === "disabled") {
    return {
      allowed: false,
      reason: "MODE_DISABLED",
      details: "Application mode is disabled",
      workOrderDate,
    };
  }

  if (mode === "all_companies") {
    return {
      allowed: true,
      reason: "POLICY_ALLOWED_ALL_COMPANIES",
      details: "All companies are allowed by application mode",
      workOrderDate,
    };
  }

  if (mode === "granite_only") {
    if (isGranite) {
      return {
        allowed: true,
        reason: "POLICY_ALLOWED_GRANITE",
        details: "Granite job allowed by granite_only mode",
        workOrderDate,
      };
    }

    if (isDateOverride) {
      return {
        allowed: true,
        reason: "POLICY_ALLOWED_DATE_OVERRIDE",
        details: `Non-Granite job allowed on override date ${workOrderDate}`,
        workOrderDate,
      };
    }
  }

  return {
    allowed: false,
    reason: "POLICY_REJECTED",
    details:
      mode === "granite_only"
        ? `Non-Granite jobs are allowed only on override dates (${overrideDates.join(", ") || "none configured"})`
        : `Unsupported application mode: ${mode}`,
    workOrderDate,
  };
}

// Function to check if any requested start is within working hours.
function isWithinWorkingHours(startTime, timeWindow = {}) {
  const workStartTime = CONFIG.TIME.WORK_START_TIME;
  const workEndTime = CONFIG.TIME.WORK_END_TIME;

  const jobStart = new Date(startTime);
  const [workStartH, workStartM] = workStartTime.split(":").map(Number);
  const [workEndH, workEndM] = workEndTime.split(":").map(Number);
  const jobStartMinutes = getEtMinutes(startTime);
  const jobLatestStartMinutes = timeWindow.latestStart
    ? getEtMinutes(timeWindow.latestStart)
    : jobStartMinutes;
  const workStartMinutes = workStartH * 60 + workStartM;
  const workEndMinutes = workEndH * 60 + workEndM;

  // The start window is workable if it overlaps the configured workday.
  const isWithinHours =
    jobLatestStartMinutes >= workStartMinutes &&
    jobStartMinutes <= workEndMinutes;

  logger.info(
    `Working Hours Check:
    - Job Date (Local): ${jobStart.toLocaleDateString()}
    - Earliest Start (ET): ${String(Math.floor(jobStartMinutes / 60)).padStart(2, "0")}:${String(jobStartMinutes % 60).padStart(2, "0")}
    - Latest Start (ET): ${String(Math.floor(jobLatestStartMinutes / 60)).padStart(2, "0")}:${String(jobLatestStartMinutes % 60).padStart(2, "0")}
    - Work Hours: ${workStartTime} - ${workEndTime}
    - Within Hours: ${isWithinHours}`,
    "SCHEDULE_CHECK"
  );

  return isWithinHours;
}

function getBaseHourlyRate(platform) {
  const platformRate =
    platform === "FieldNation"
      ? CONFIG.RATES.BASE_HOURLY_RATE_FIELDNATION
      : CONFIG.RATES.BASE_HOURLY_RATE_WORKMARKET;
  return platformRate || CONFIG.RATES.BASE_HOURLY_RATE;
}

function getOfferedPaymentMetrics(workOrder, estHours) {
  const isBlended =
    workOrder.payType === "blended" &&
    workOrder.payStructure?.base &&
    workOrder.payStructure?.additional;

  if (isBlended) {
    const { base, additional } = workOrder.payStructure;
    const baseUnits = Number(base.units) || 0;
    const additionalUnits = Number(additional.units) || 0;
    const baseAmount = Number(base.amount) || 0;
    const additionalRate = Number(additional.amount) || 0;
    const componentRates = [];

    if (baseUnits > 0) componentRates.push(baseAmount / baseUnits);
    if (additionalUnits > 0) componentRates.push(additionalRate);

    const calculatedMaximum =
      baseAmount + additionalUnits * additionalRate;

    return {
      total: workOrder.payRange.max || calculatedMaximum,
      rate:
        componentRates.length > 0
          ? Math.min(...componentRates)
          : calculatedMaximum / (estHours || 1),
    };
  }

  const isHourly = workOrder.payType === "hourly" || workOrder.hourlyRate > 0;
  if (isHourly) {
    const rate = workOrder.hourlyRate || workOrder.payRange?.min || 0;
    return {
      total: workOrder.payRange?.max || rate * estHours,
      rate,
    };
  }

  const total = workOrder.payRange?.max || 0;
  return {
    total,
    rate: total / (estHours || 1),
  };
}

function isPaymentEligible(workOrder) {
  const isFieldNation = workOrder.platform === "FieldNation";
  const MIN_HOURLY_RATE = getBaseHourlyRate(workOrder.platform);
  const estHours = workOrder.estLaborHours || CONFIG.TIME.DEFAULT_LABOR_HOURS;
  const platformMinTotal = isFieldNation
    ? CONFIG.RATES.MIN_PAY_THRESHOLD_FIELDNATION
    : CONFIG.RATES.MIN_PAY_THRESHOLD_WORKMARKET;

  // Lead-time strategy: when enabled, the minimum acceptable total pay depends
  // on how far out the job starts (and Granite-premium tickets are exempt).
  // When disabled, fall back to the platform's single threshold (unchanged).
  const minTotal = isStrategyEnabled()
    ? getMinPayThreshold(workOrder)
    : platformMinTotal;

  // Total pay and hourly rate are separate for blended work orders. Their
  // maximum total may cover base + additional hours, while estLaborHours only
  // describes the scheduled base duration. Evaluate each blended component's
  // actual rate instead of dividing the maximum total by the shorter duration.
  const { total: theirTotal, rate: theirRate } = getOfferedPaymentMetrics(
    workOrder,
    estHours
  );

  const effectiveDistance =
    (workOrder.distance || 0) + CONFIG.DISTANCE.DISTANCE_PADDING_MILES;
  const TRAVEL_THRESHOLD = CONFIG.DISTANCE.TRAVEL_THRESHOLD_MILES;
  const needsTravelCounter = effectiveDistance > TRAVEL_THRESHOLD;
  const travelDetails = needsTravelCounter
    ? `Travel required (${workOrder.distance}mi reported + ${CONFIG.DISTANCE.DISTANCE_PADDING_MILES}mi padding = ${effectiveDistance}mi > ${TRAVEL_THRESHOLD}mi)`
    : null;

  const isHourly = workOrder.payType === "hourly" || workOrder.hourlyRate > 0;
  const potentialRate = (isHourly && CONFIG.IS_COUNTER_RATES)
    ? Math.max(theirRate, MIN_HOURLY_RATE)
    : theirRate;
  const potentialTotal = isHourly
    ? Math.round(potentialRate * estHours)
    : theirTotal;

  // RULE 1: If total pay is less than minimum -> ALWAYS REJECT (no counter)
  // When IS_COUNTER_RATES is enabled, evaluate against potentialTotal at our base
  // rate so orders whose counter meets the threshold (e.g. 3h @ $50 -> 3h @ $65 = $195 >= $180)
  // are not prematurely rejected before Rule 2 can generate the rate counter.
  if (CONFIG.ENFORCE_MIN_PAYMENT && potentialTotal < minTotal) {
    const details = `Total pay $${theirTotal}${isHourly && CONFIG.IS_COUNTER_RATES ? ` (countered: $${potentialTotal})` : ""} is below minimum threshold $${minTotal}`;
    logger.info(
      `Payment Analysis: ${details} -> REJECT`,
      workOrder.platform,
      workOrder.id
    );
    return { isAcceptable: false, issue: "BELOW_MINIMUM", details };
  }

  // RULE 2: Total pay is OK. But is the rate below BASE_HOURLY_RATE?
  if (theirRate < MIN_HOURLY_RATE) {
    const details = `Rate $${Math.round(theirRate)}/hr is below base rate $${MIN_HOURLY_RATE}/hr`;
    logger.info(
      `Payment Analysis: ${details} -> ${CONFIG.IS_COUNTER_RATES ? "COUNTER" : "REJECT"}`,
      workOrder.platform,
      workOrder.id
    );
    return { isAcceptable: false, issue: "LOW_RATE", details };
  }

  // RULE 3: Payment is good. How about travel?
  if (needsTravelCounter) {
    logger.info(
      `Payment Analysis: Pay OK, but ${travelDetails} -> COUNTER`,
      workOrder.platform,
      workOrder.id
    );
    return { isAcceptable: false, issue: "TRAVEL", details: travelDetails };
  }

  logger.info(
    `Payment Analysis: OK -> ACCEPT`,
    workOrder.platform,
    workOrder.id
  );
  return { isAcceptable: true, issue: null, details: "Pay and distance OK" };
}

function getJobDurationMs(workOrder) {
  return (
    (workOrder.estLaborHours || CONFIG.TIME.DEFAULT_LABOR_HOURS) *
    60 *
    60 *
    1000
  );
}

function calculateTravelMinutes(workOrder) {
  const distance = workOrder.distance || 0;
  if (distance <= 0) return 0;
  const travelHours = distance / CONFIG.DISTANCE.AVERAGE_SPEED;
  return Math.round(travelHours * 60);
}

function isSameDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export async function checkAvailabilityNew(workOrder, loadBlocks = getAvailableBlocks) {
  const capacity = getBookingCapacity(workOrder);
  const { free, busy } = await loadBlocks({
    date: getWorkOrderLocalDate(workOrder),
    daysToCheck: AVAILABILITY_LOOKAHEAD_DAYS,
    withBusy: true,
    capacity,
  });

  const base = evaluateFit(workOrder, free, busy);
  if (base.fitDecision.action === "APPLY") return base;

  // Not free at the requested time as-is: see whether a booked job with an
  // arrival window can start earlier/later inside that window to make room.
  const requestedDay = new Date(workOrder.time.start);
  const { startMinutes, endMinutes } = parseWorkHours();
  const [y, m, d] = getWorkOrderLocalDate(workOrder).split("-").map(Number);
  const candidates = buildFlexibleScenarios(busy, requestedDay, {
    workEndMinutes: endMinutes,
    gapMinutes: CONFIG.TIME.ARRIVAL_WINDOW_AFTER_JOB_MINUTES,
  }).map(scenario => {
    const scenarioFree = computeFreeBlocks({
      startDate: new Date(y, m - 1, d),
      daysToCheck: AVAILABILITY_LOOKAHEAD_DAYS,
      busyBlocks: scenario.busy,
      workStartMinutes: startMinutes,
      workEndMinutes: endMinutes,
      bufferMinutes: CONFIG.TIME.BUFFER_MINUTES,
      capacity,
    });
    return { ...evaluateFit(workOrder, scenarioFree, scenario.busy), scenario };
  });

  const isSameDayCounter = result =>
    result.fitDecision.action === "COUNTER_DATES" &&
    isSameDay(result.fitDecision.counterDate.start, requestedDay);
  const chosen =
    candidates.find(c => c.fitDecision.action === "APPLY") ||
    (isSameDayCounter(base) ? null : candidates.find(isSameDayCounter));
  if (!chosen) return base;

  const { scenario, ...result } = chosen;
  const fit = result.fitDecision.action === "APPLY" ? result.fitResult : result.shiftedResult;
  const scheduleNote = describeFlexiblePlacements(scenario.placements, fit.start, fit.end);
  logger.info(
    `Fits by using the arrival window of a booked job: ${scheduleNote}`,
    workOrder.platform,
    workOrder.id
  );
  return { ...result, scheduleNote };
}

function evaluateFit(workOrder, availableBlocks, busyBlocks) {
  const woDateString = getWorkOrderLocalDate(workOrder);
  const travelMin = calculateTravelMinutes(workOrder);
  const arrivalOptions = {
    busyBlocks,
    arrivalWindowMinutes: CONFIG.TIME.ARRIVAL_WINDOW_AFTER_JOB_MINUTES,
  };
  const durationMs = getJobDurationMs(workOrder);
  const estHours = workOrder.estLaborHours || CONFIG.TIME.DEFAULT_LABOR_HOURS;

  let woEarliestStart = new Date(workOrder.time.start);
  const woLatestStart = workOrder.time.latestStart
    ? new Date(workOrder.time.latestStart)
    : new Date(workOrder.time.start);

  // Morning reserve (strategy Phase B): for small, non-premium, same-day jobs,
  // push the earliest acceptable start to the configured time so mornings stay
  // open for a potential big same-day ticket. No-op when the strategy is off.
  const sameDaySmallEarliest = getSameDaySmallEarliestStart(workOrder);
  if (sameDaySmallEarliest && sameDaySmallEarliest > woEarliestStart) {
    woEarliestStart = sameDaySmallEarliest;
  }

  const [lcsH, lcsM] =
    CONFIG.TIME.LATEST_COUNTER_START_TIME.split(":").map(Number);
  const latestCounterStart = new Date(
    woEarliestStart.getFullYear(),
    woEarliestStart.getMonth(),
    woEarliestStart.getDate(),
    lcsH,
    lcsM
  );

  const sameDayBlocks = availableBlocks.filter(b =>
    isSameDay(b.start, woEarliestStart)
  );
  const nextDayBlocks = availableBlocks.filter(
    b => !isSameDay(b.start, woEarliestStart)
  );

  const fitResult = findFitBlock(
    sameDayBlocks,
    {
      earliestStart: woEarliestStart,
      latestStart: woLatestStart,
      durationMs,
    },
    travelMin,
    { ...arrivalOptions, preserveRequestedWindow: Boolean(workOrder.isRequestedWindow) }
  );

  const shiftedSameDay = findFitBlock(
    sameDayBlocks,
    {
      earliestStart: woEarliestStart,
      latestStart: latestCounterStart,
      durationMs,
    },
    travelMin,
    arrivalOptions
  );

  let shiftedResult = shiftedSameDay;
  if (
    !shiftedSameDay.fits &&
    CONFIG.IS_COUNTER_DAYS &&
    nextDayBlocks.length > 0
  ) {
    shiftedResult = findFitBlock(
      nextDayBlocks,
      {
        earliestStart: new Date(0),
        latestStart: new Date(2099, 0, 1),
        durationMs,
      },
      travelMin,
      arrivalOptions
    );
  }

  const shiftedBlock = shiftedResult.block;
  const shiftedIsLast = shiftedResult.isLastBlockOfDay;
  const shiftedEffDurationMin = shiftedResult.effectiveDurationMinutes;

  // The requested window length (only meaningful when the WO is a true window).
  const requestedWindowMs = workOrder.isRequestedWindow
    ? Math.max(0, woLatestStart.getTime() - woEarliestStart.getTime()) ||
      Math.max(0, new Date(workOrder.time.end).getTime() - woEarliestStart.getTime())
    : 0;

  const fitDecision = decideFitAction({
    exactFit: fitResult,
    shiftedFit: shiftedResult,
    requestedStart: woEarliestStart,
    isRequestedWindow: Boolean(workOrder.isRequestedWindow),
    requestedWindowMs,
  });

  console.log(`\n=== Availability Fit Check ===`);
  console.log(`WO Date: ${woDateString}`);
  console.log(
    `WO Window: ${woEarliestStart.toLocaleString()} — ${woLatestStart.toLocaleString()}`
  );
  console.log(
    `Duration: ${estHours}h, Distance: ${workOrder.distance}mi, Travel: ${travelMin}min one-way`
  );
  console.log(
    `Latest same-day counter start: ${latestCounterStart.toLocaleTimeString()}, IS_COUNTER_DAYS: ${CONFIG.IS_COUNTER_DAYS}`
  );
  console.log(
    `Available Blocks (${availableBlocks.length}): ${sameDayBlocks.length} today, ${nextDayBlocks.length} future`
  );
  availableBlocks.forEach((b, i) =>
    console.log(
      `  ${i + 1}. ${b.start.toLocaleString()} — ${b.end.toLocaleString()}`
    )
  );
  console.log(
    `Exact Fit: ${fitResult.fits}${fitResult.block ? ` → ${fitResult.block.start.toLocaleString()} — ${fitResult.block.end.toLocaleString()}` : " — NO FIT"}`
  );
  console.log(
    `Shifted Fit: ${shiftedResult.fits}${shiftedBlock ? ` → ${shiftedBlock.start.toLocaleString()} — ${shiftedBlock.end.toLocaleString()} (eff. ${shiftedEffDurationMin}min${shiftedIsLast ? ", last block — no return" : ", round-trip"})` : " — NO FIT"}`
  );
  console.log(
    `Fit Decision: ${fitDecision.action}${fitDecision.counterDate ? ` → ${fitDecision.counterDate.start.toLocaleString()} — ${fitDecision.counterDate.end.toLocaleString()} (${fitDecision.counterDate.durationMinutes}min start interval)` : ""}`
  );
  console.log(`================================\n`);

  return { fitResult, shiftedResult, fitDecision, availableBlocks, busyBlocks };
}

// Find free time slots on a given day based on busy blocks
function findFreeSlots(workOrderDate, busyBlocks, minDurationMinutes = 60) {
  const BUFFER = CONFIG.TIME.BUFFER_MINUTES * 60 * 1000;
  const [wsH, wsM] = CONFIG.TIME.WORK_START_TIME.split(":").map(Number);
  const [weH, weM] = CONFIG.TIME.WORK_END_TIME.split(":").map(Number);

  const dayStart = new Date(
    workOrderDate.getFullYear(),
    workOrderDate.getMonth(),
    workOrderDate.getDate(),
    wsH,
    wsM
  ).getTime();
  const dayEnd = new Date(
    workOrderDate.getFullYear(),
    workOrderDate.getMonth(),
    workOrderDate.getDate(),
    weH,
    weM
  ).getTime();

  // Sort busy blocks by start time and merge overlapping ones
  const sorted = [...busyBlocks]
    .map(b => ({ start: b.start.getTime(), end: b.end.getTime() }))
    .sort((a, b) => a.start - b.start);

  const merged = [];
  for (const block of sorted) {
    if (merged.length === 0 || block.start > merged[merged.length - 1].end) {
      merged.push({ ...block });
    } else {
      merged[merged.length - 1].end = Math.max(
        merged[merged.length - 1].end,
        block.end
      );
    }
  }

  // Find gaps between busy blocks within work hours
  const freeSlots = [];
  let cursor = dayStart;

  for (const block of merged) {
    const gapStart = cursor + BUFFER;
    const gapEnd = block.start - BUFFER;
    if (
      gapEnd > gapStart &&
      gapEnd - gapStart >= minDurationMinutes * 60 * 1000
    ) {
      freeSlots.push({
        start: new Date(gapStart),
        end: new Date(gapEnd),
        durationMinutes: Math.round((gapEnd - gapStart) / (60 * 1000)),
      });
    }
    cursor = Math.max(cursor, block.end);
  }

  // Check gap after last event until end of work day
  const finalGapStart = cursor + BUFFER;
  if (
    finalGapStart < dayEnd &&
    dayEnd - finalGapStart >= minDurationMinutes * 60 * 1000
  ) {
    freeSlots.push({
      start: new Date(finalGapStart),
      end: new Date(dayEnd),
      durationMinutes: Math.round((dayEnd - finalGapStart) / (60 * 1000)),
    });
  }

  logger.info(
    `Free Slots Found: ${freeSlots.length}
    ${freeSlots.map((s, i) => `  ${i + 1}. ${s.start.toLocaleTimeString()} - ${s.end.toLocaleTimeString()} (${s.durationMinutes} min)`).join("\n    ")}`,
    "COUNTER_DATES"
  );

  return freeSlots;
}

function calculateCounterOffer(workOrder) {
  const MIN_HOURLY_RATE = getBaseHourlyRate(workOrder.platform);
  const estHours = workOrder.estLaborHours || CONFIG.TIME.DEFAULT_LABOR_HOURS;

  // Travel rules:
  // - When FLAT_TRAVEL > 0, it is a universal minimum floor.
  // - When FLAT_TRAVEL <= 0, travel only applies after crossing the threshold.
  const effectiveDistance =
    (workOrder.distance || 0) + CONFIG.DISTANCE.DISTANCE_PADDING_MILES;
  let travelExpense = 0;
  const mileageTravel = Math.round(
    effectiveDistance * CONFIG.DISTANCE.TRAVEL_RATE_PER_MILE
  );

  if (CONFIG.FLAT_TRAVEL > 0) {
    travelExpense = Math.max(mileageTravel, CONFIG.FLAT_TRAVEL);
  } else if (effectiveDistance > CONFIG.DISTANCE.TRAVEL_THRESHOLD_MILES) {
    travelExpense = mileageTravel;
  }

  const roundTo = CONFIG.DISTANCE.TRAVEL_ROUND_TO || 1;
  if (travelExpense > 0 && roundTo > 1) {
    travelExpense = Math.ceil(travelExpense / roundTo) * roundTo;
  }

  // Determine pay type from order data
  const isBlended =
    workOrder.payType === "blended" &&
    workOrder.payStructure?.base &&
    workOrder.payStructure?.additional;
  const isHourly =
    !isBlended && (workOrder.payType === "hourly" || workOrder.hourlyRate > 0);

  let counterRate;
  let counterTotal;
  let payType;

  let counterPayStructure = null;
  if (isBlended) {
    // Keep the buyer's blended SHAPE (type + base/additional units), but apply
    // our rate to the amounts. base.amount is a total for base.units hours;
    // additional.amount is a per-hour rate.
    payType = "blended";
    const { base, additional } = workOrder.payStructure;
    const baseUnits = parseInt(base.units) || 0;
    const addUnits = parseInt(additional.units) || 0;
    const theirBaseRate = baseUnits ? base.amount / baseUnits : 0;
    const theirAddRate = parseFloat(additional.amount) || 0;
    const theirRate = Math.max(theirBaseRate, theirAddRate);
    counterRate = Math.max(theirRate, MIN_HOURLY_RATE);
    counterPayStructure = {
      type: "blended",
      base: { units: baseUnits, amount: Math.round(counterRate * baseUnits) },
      additional: { units: addUnits, amount: counterRate },
    };
    counterTotal = counterPayStructure.base.amount + addUnits * counterRate;
  } else if (isHourly) {
    payType = "hourly";
    const theirRate = workOrder.hourlyRate || workOrder.payRange.min || 0;
    counterRate = Math.max(theirRate, MIN_HOURLY_RATE);
    counterTotal = Math.round(counterRate * estHours);
  } else {
    payType = "fixed";
    const theirAmount = workOrder.payRange.max || 0;
    const minTotal = MIN_HOURLY_RATE * estHours;
    counterTotal = Math.max(theirAmount, minTotal);
    counterRate = Math.round(counterTotal / estHours);
  }

  logger.info(
    `Counter offer generated: Type: ${payType}, Rate: $${counterRate}/hr × ${estHours}hrs = $${counterTotal} + Travel: $${travelExpense} (distance ${workOrder.distance}mi, effective ${effectiveDistance}mi)`,
    workOrder.platform,
    workOrder.id
  );

  return {
    shouldCounterOffer: true,
    payType: payType,
    counterRate: counterRate,
    baseAmount: counterTotal,
    estHours: estHours,
    travelExpense: travelExpense,
    // Rate-adjusted blended shape the FieldNation poster mirrors into pay.
    payStructure: counterPayStructure,
  };
}

async function evaluateEligibilityInternal(workOrder, availabilityCtx) {
  logger.info(
    `Checking eligibility - Distance: ${workOrder.distance}mi, Est. Hours: ${workOrder.estLaborHours}`,
    workOrder.platform,
    workOrder.id
  );

  const woStartMs = new Date(workOrder.time.start).getTime();
  if (Number.isFinite(woStartMs) && woStartMs < Date.now()) {
    const details = `Requested start ${new Date(woStartMs).toLocaleString()} is in the past`;
    logger.info(`Job skipped: ${details}`, workOrder.platform, workOrder.id);
    return {
      eligible: false,
      counterOffer: null,
      reason: "WO_IN_PAST",
      rejectDetails: details,
    };
  }

  const policyCheck = evaluateApplicationPolicy(workOrder);

  if (!policyCheck.allowed) {
    logger.info(
      `Job rejected by application policy: ${policyCheck.details}`,
      workOrder.platform,
      workOrder.id
    );
    return {
      eligible: false,
      counterOffer: null,
      reason: policyCheck.reason,
      rejectDetails: policyCheck.details,
      policyReason: policyCheck.reason,
      workOrderDate: policyCheck.workOrderDate,
    };
  }

  const isInWorkingHours = isWithinWorkingHours(
    workOrder.time.start,
    workOrder.time
  );

  // Outside-hours jobs may still counter with an in-hours slot if enabled.
  if (!isInWorkingHours) {
    if (!CONFIG.IS_COUNTER_DATES) {
      logger.info(
        `Job rejected: Outside working hours (${CONFIG.TIME.WORK_START_TIME}-${CONFIG.TIME.WORK_END_TIME})`,
        workOrder.platform,
        workOrder.id
      );
      return {
        eligible: false,
        counterOffer: null,
        reason: "OUTSIDE_WORKING_HOURS",
      };
    }
  }

  if (
    workOrder.platform === "FieldNation" ||
    workOrder.platform === "WorkMarket"
  ) {
    // STEP 1: Payment first — BELOW_MINIMUM auto-rejects regardless of availability.
    const paymentCheck = isPaymentEligible(workOrder);

    if (!paymentCheck.isAcceptable && paymentCheck.issue === "BELOW_MINIMUM") {
      logger.info(
        `Job rejected: Payment below minimum threshold - ${paymentCheck.details}. Rejecting without counter.`,
        workOrder.platform,
        workOrder.id
      );
      return {
        eligible: false,
        counterOffer: null,
        reason: "PAYMENT_BELOW_MINIMUM",
        rejectDetails: paymentCheck.details,
      };
    }

    // STEP 2: Availability fit (exact, then shifted same-day, then next-day if enabled).
    let availabilityFitResult;
    try {
      availabilityFitResult = await checkAvailabilityNew(workOrder);
      if (availabilityCtx) {
        availabilityCtx.computed = true;
        availabilityCtx.availableBlocks = availabilityFitResult.availableBlocks;
        availabilityCtx.busyBlocks = availabilityFitResult.busyBlocks;
        availabilityCtx.scheduleNote = availabilityFitResult.scheduleNote;
      }
    } catch (err) {
      logger.info(
        `Availability fit check failed: ${err.message}`,
        workOrder.platform,
        workOrder.id
      );

      const failureReason = classifyAvailabilityError(err);
      if (failureReason === "AVAILABILITY_AUTH_REQUIRED") {
        return {
          eligible: false,
          counterOffer: null,
          reason: "AVAILABILITY_AUTH_REQUIRED",
          rejectDetails: err.message,
        };
      }

      return {
        eligible: false,
        counterOffer: null,
        reason: failureReason,
        rejectDetails: describeScheduleConflict(workOrder, {
          error: err.message,
        }),
      };
    }

    const availabilityFitDecision = availabilityFitResult.fitDecision;

    if (availabilityFitDecision.action === "COUNTER_DATES") {
      if (CONFIG.IS_COUNTER_DATES) {
        // Strategy guard: don't slip a small job into a later-day (advance) slot
        // it would never have cleared the pay bar for. Granite-premium exempt;
        // no-op when the strategy is disabled or the slot is same-day.
        const counterStart = availabilityFitDecision.counterDate?.start;
        if (shouldSkipAdvanceCounter(workOrder, counterStart)) {
          const details = describeAdvanceCounterRejection(workOrder, counterStart);
          logger.info(
            `Job rejected: ${details}`,
            workOrder.platform,
            workOrder.id
          );
          return {
            eligible: false,
            counterOffer: null,
            reason: "PAYMENT_BELOW_MINIMUM",
            rejectDetails: details,
          };
        }

        logger.info(
          `Shifted fit found - countering with start interval: ${availabilityFitDecision.counterDate.start.toLocaleTimeString()} - ${availabilityFitDecision.counterDate.end.toLocaleTimeString()}`,
          workOrder.platform,
          workOrder.id
        );
        const counterOffer = calculateCounterOffer(workOrder);
        counterOffer.counterDate = availabilityFitDecision.counterDate;
        return {
          eligible: false,
          counterOffer,
          reason: "COUNTER_DATES",
        };
      }

      logger.info(
        `Job rejected: Shifted fit found but counter dates are disabled`,
        workOrder.platform,
        workOrder.id
      );
      return {
        eligible: false,
        counterOffer: null,
        reason: "SLOT_UNAVAILABLE",
        rejectDetails:
          "An alternative slot was found, but date counter-offers are disabled.",
      };
    }

    if (availabilityFitDecision.action === "NO_FIT") {
      logger.info(
        `Job rejected: No exact or shifted availability fit found`,
        workOrder.platform,
        workOrder.id
      );
      return {
        eligible: false,
        counterOffer: null,
        reason: "SLOT_UNAVAILABLE",
        rejectDetails: describeScheduleConflict(workOrder, {
          outsideWorkingHours: !isInWorkingHours,
        }),
      };
    }

    if (paymentCheck.isAcceptable) {
      return {
        eligible: true,
        counterOffer: null,
        reason: "ELIGIBLE",
      };
    }

    if (paymentCheck.issue === "LOW_RATE") {
      const willCounter = CONFIG.IS_COUNTER_RATES;
      logger.info(
        `Job rejected: Rate too low - ${paymentCheck.details}. ${willCounter ? "Generating counter offer." : "IS_COUNTER_RATES is false, rejecting without counter."}`,
        workOrder.platform,
        workOrder.id
      );
      return {
        eligible: false,
        counterOffer: willCounter ? calculateCounterOffer(workOrder) : null,
        reason: "PAYMENT_INSUFFICIENT",
        rejectDetails: paymentCheck.details,
      };
    }

    if (paymentCheck.issue === "TRAVEL") {
      logger.info(
        `Job rejected: Travel required - ${paymentCheck.details}. Generating counter offer with travel.`,
        workOrder.platform,
        workOrder.id
      );
      return {
        eligible: false,
        counterOffer: calculateCounterOffer(workOrder),
        reason: "TRAVEL_REQUIRED",
        rejectDetails: paymentCheck.details,
      };
    }
  }

  // Unknown platform
  logger.info(
    `Unknown platform: ${workOrder.platform}`,
    workOrder.platform,
    workOrder.id
  );

  return {
    eligible: false,
    counterOffer: null,
    reason: "UNKNOWN_PLATFORM",
  };
}

// Public entry point. Wraps the core evaluation and, when the availability
// check actually ran, attaches the computed free/busy blocks under
// `_availabilitySnapshot` so callers (e.g. replay logging) can reuse them
// instead of re-fetching the calendar.
async function isEligibleForApplication(workOrder) {
  const blocked = findBlockedKeyword(workOrder, CONFIG.BLOCKED_KEYWORDS);
  if (blocked) {
    return {
      eligible: false,
      counterOffer: null,
      reason: "BLOCKED_KEYWORD",
      rejectDetails: `Blocked keyword "${blocked.keyword}" in ${blocked.field}`,
    };
  }
  const maxDistance = CONFIG.DISTANCE.MAX_APPLICATION_DISTANCE_MILES;
  if (isBeyondMaxApplicationDistance(workOrder.distance)) {
    return {
      eligible: false,
      counterOffer: null,
      reason: "DISTANCE_TOO_FAR",
      rejectDetails: `Reported one-way distance ${workOrder.distance}mi exceeds ${maxDistance}mi limit`,
    };
  }
  const availabilityCtx = {};
  const result = await evaluateEligibilityInternal(workOrder, availabilityCtx);
  if (availabilityCtx.scheduleNote && (result.eligible || result.counterOffer)) {
    result.scheduleNote = availabilityCtx.scheduleNote;
  }
  if (availabilityCtx.computed) {
    result._availabilitySnapshot = {
      availableBlocks: availabilityCtx.availableBlocks,
      busyBlocks: availabilityCtx.busyBlocks,
    };
  }
  return result;
}

export default isEligibleForApplication;
export {
  calculateCounterOffer,
  evaluateApplicationPolicy,
  findFreeSlots,
  isPaymentEligible,
  getWorkOrderLocalDate,
  isGraniteCompany,
  isBeyondMaxApplicationDistance,
};
