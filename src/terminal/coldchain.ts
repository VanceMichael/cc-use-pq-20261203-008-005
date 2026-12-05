import { allow, available, digest, exactInstant, fields, fingerprint, id, integer, list, lookup,
  object, option, requireThat, scoped, sum, text } from "../rules.js";
import type { Context, Data } from "../rules.js";
import type { Booking, Bookings } from "../booking/reservations.js";
import type { Slots } from "../booking/calendar.js";
import type { GateBook, Refusals } from "./gates.js";
import type { Yard } from "./yard.js";
import { chainFor } from "./custody.js";
import type { Custody } from "./custody.js";

export interface TempTerms {
  min: number;
  max: number;
  maxExposureMs: number;
}

export interface Outage {
  id: string;
  bay: string;
  terminal: string;
  startedAt: number;
  recoveredAt?: number;
  reportedBy: string;
  recordedAt: number;
  hash: string;
}

export interface TempSpan {
  from: number;
  to: number;
  celsius: number;
}

export interface TempReport {
  id: string;
  bay: string;
  terminal: string;
  device: string;
  spans: TempSpan[];
  evidence: string;
  recordedBy: string;
  recordedAt: number;
  hash: string;
}

export type DispositionOutcome = "release" | "return" | "accepted" | "compromised";

export interface Disposition {
  id: string;
  booking: string;
  outcome: DispositionOutcome;
  token: string;
  status: AssessmentStatus;
  exposureMs: number;
  gapMs: number;
  evidence: string;
  reason: string;
  reviewer: string;
  at: number;
  supersedes?: string;
  hash: string;
}

export interface ColdChain {
  outages: Record<string, Outage>;
  reports: Record<string, TempReport>;
  quality: {
    records: Record<string, Disposition>;
    byBooking: Record<string, string>;
  };
}

export function emptyColdChain(): ColdChain {
  return { outages: {}, reports: {}, quality: { records: {}, byBooking: {} } };
}

export function normalizeTemp(raw: unknown): TempTerms {
  const data = object(raw, "temperature terms");
  fields(data, ["min", "max", "maxExposureMs"]);
  const min = integer(data.min, "zone min", -100, 100);
  const max = integer(data.max, "zone max", -100, 100);
  requireThat(min < max, "invalid-zone", "zone min must be below zone max", 400);
  return { min, max, maxExposureMs: integer(data.maxExposureMs, "allowed exposure", 0, 31_536_000_000) };
}

export function activeOutage(cold: ColdChain, bay: string): Outage | undefined {
  return Object.values(cold.outages).find(item => item.bay === bay && item.recoveredAt === undefined);
}

export function recordOutage(cold: ColdChain, yard: Yard, input: Data, ctx: Context): Outage {
  allow(ctx.actor, "clerk", "gate");
  fields(input, ["id", "bay", "at"]);
  const key = id(input.id);
  available(cold.outages, key, "cooling outage");
  const bay = lookup(yard.bays, id(input.bay), "bay");
  scoped(ctx.actor, bay.terminal);
  requireThat(bay.chilled, "bay-not-chilled", bay.id);
  requireThat(!activeOutage(cold, bay.id), "outage-active", bay.id);
  const body = {
    id: key, bay: bay.id, terminal: bay.terminal, startedAt: exactInstant(input.at, ctx.now),
    reportedBy: ctx.actor.name, recordedAt: ctx.now,
  };
  const outage = { ...body, hash: digest(body) };
  cold.outages[key] = outage;
  return outage;
}

export function recoverCooling(cold: ColdChain, yard: Yard, input: Data, ctx: Context): Outage {
  allow(ctx.actor, "clerk", "gate");
  fields(input, ["bay", "at"]);
  const bay = lookup(yard.bays, id(input.bay), "bay");
  scoped(ctx.actor, bay.terminal);
  const outage = activeOutage(cold, bay.id);
  requireThat(outage, "outage-not-active", bay.id);
  const at = exactInstant(input.at, ctx.now);
  requireThat(at >= outage!.startedAt, "recovery-before-start", bay.id, 400);
  outage!.recoveredAt = at;
  return outage!;
}

export function recordReport(cold: ColdChain, yard: Yard, input: Data, ctx: Context): TempReport {
  allow(ctx.actor, "clerk", "gate");
  fields(input, ["id", "bay", "device", "spans", "evidence"]);
  const key = id(input.id);
  available(cold.reports, key, "temperature report");
  const bay = lookup(yard.bays, id(input.bay), "bay");
  scoped(ctx.actor, bay.terminal);
  const spans = list(input.spans, "reading spans", raw => {
    const data = object(raw, "reading span");
    fields(data, ["from", "to", "celsius"]);
    const from = integer(data.from, "span start", 0, ctx.now);
    const to = integer(data.to, "span end", 0, ctx.now);
    requireThat(from < to, "invalid-span", "span start must precede span end", 400);
    return { from, to, celsius: integer(data.celsius, "celsius", -100, 100) };
  }, 500);
  for (let index = 1; index < spans.length; index += 1) {
    requireThat(spans[index - 1]!.to <= spans[index]!.from, "span-overlap",
      "spans must be ordered and non-overlapping", 400);
  }
  const body = {
    id: key, bay: bay.id, terminal: bay.terminal, device: id(input.device, "device"), spans,
    evidence: fingerprint(input.evidence), recordedBy: ctx.actor.name, recordedAt: ctx.now,
  };
  const report = { ...body, hash: digest(body) };
  cold.reports[key] = report;
  return report;
}

interface Interval {
  from: number;
  to: number;
}

function intersect(a: Interval, b: Interval): Interval | undefined {
  const from = Math.max(a.from, b.from);
  const to = Math.min(a.to, b.to);
  return from < to ? { from, to } : undefined;
}

function merge(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (last && interval.from <= last.to) {
      last.to = Math.max(last.to, interval.to);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function subtract(window: Interval, covered: Interval[]): Interval[] {
  const gaps: Interval[] = [];
  let cursor = window.from;
  for (const interval of merge(covered)) {
    const from = Math.max(interval.from, window.from);
    const to = Math.min(interval.to, window.to);
    if (from > cursor) {
      gaps.push({ from: cursor, to: from });
    }
    cursor = Math.max(cursor, to);
  }
  if (cursor < window.to) {
    gaps.push({ from: cursor, to: window.to });
  }
  return gaps;
}

export type AssessmentStatus = "within" | "exceeded" | "incomplete";

export interface Assessment {
  affected: boolean;
  status: AssessmentStatus;
  exposureMs: number;
  gapMs: number;
  exposures: Interval[];
  gaps: Interval[];
}

export function assess(cold: ColdChain, custody: Custody, booking: Booking, now: number): Assessment {
  const terms = booking.temp;
  if (!terms) {
    return { affected: false, status: "within", exposureMs: 0, gapMs: 0, exposures: [], gaps: [] };
  }
  const exposures: Interval[] = [];
  const gaps: Interval[] = [];
  let affected = false;
  for (const segment of chainFor(custody, booking.id)) {
    if (segment.kind !== "bay") {
      continue;
    }
    const stay: Interval = { from: segment.from, to: segment.to ?? now };
    const spans = Object.values(cold.reports).filter(item => item.bay === segment.ref)
      .flatMap(item => item.spans);
    for (const span of spans) {
      if (span.celsius < terms.min || span.celsius > terms.max) {
        const overlap = intersect(span, stay);
        if (overlap) {
          exposures.push(overlap);
        }
      }
    }
    for (const outage of Object.values(cold.outages)) {
      if (outage.bay !== segment.ref) {
        continue;
      }
      const window = intersect({ from: outage.startedAt, to: outage.recoveredAt ?? now }, stay);
      if (!window) {
        continue;
      }
      affected = true;
      const covered = spans.map(span => intersect(span, window))
        .filter((interval): interval is Interval => Boolean(interval));
      gaps.push(...subtract(window, covered));
    }
  }
  const mergedExposures = merge(exposures);
  const mergedGaps = merge(gaps);
  const exposureMs = sum(mergedExposures.map(interval => interval.to - interval.from));
  const gapMs = sum(mergedGaps.map(interval => interval.to - interval.from));
  const status: AssessmentStatus = gapMs > 0 ? "incomplete"
    : exposureMs > terms.maxExposureMs ? "exceeded" : "within";
  return { affected, status, exposureMs, gapMs, exposures: mergedExposures, gaps: mergedGaps };
}

export function assessmentToken(booking: Booking, assessment: Assessment): string {
  const { affected: _, ...material } = assessment;
  return digest({ booking: booking.id, terms: booking.temp, ...material });
}

export function currentDisposition(cold: ColdChain, booking: string): Disposition | undefined {
  const key = cold.quality.byBooking[booking];
  return key ? cold.quality.records[key] : undefined;
}

export function temperatureTodo(cold: ColdChain, custody: Custody, booking: Booking, now: number): boolean {
  if (!booking.temp || ["cancelled", "denied", "no-show"].includes(booking.state)) {
    return false;
  }
  const assessment = assess(cold, custody, booking, now);
  if (!assessment.affected) {
    return false;
  }
  const disposition = currentDisposition(cold, booking.id);
  return !disposition || disposition.token !== assessmentToken(booking, assessment);
}

export function dispose(cold: ColdChain, custody: Custody, bookings: Bookings, slots: Slots,
  gates: GateBook, refusals: Refusals, yard: Yard, input: Data, ctx: Context): Disposition {
  allow(ctx.actor, "clerk");
  fields(input, ["id", "booking", "token", "outcome", "evidence", "reason"]);
  const key = id(input.id);
  available(cold.quality.records, key, "quality disposition");
  const booking = lookup(bookings, id(input.booking, "booking"), "booking");
  requireThat(booking.temp, "not-temperature-controlled", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  const departed = booking.state === "departed" || booking.state === "received";
  requireThat(departed || booking.state === "present" || booking.state === "ready",
    "quality-state", booking.id);
  scoped(ctx.actor, departed ? slot.destination : slot.origin);
  const assessment = assess(cold, custody, booking, ctx.now);
  requireThat(assessment.affected, "not-affected", booking.id);
  const token = assessmentToken(booking, assessment);
  requireThat(fingerprint(input.token) === token, "quality-assessment-stale", booking.id);
  const outcome = option(input.outcome,
    departed ? ["accepted", "compromised"] as const : ["release", "return"] as const,
    "disposition outcome");
  const noteKey = lookup(gates.byBooking, booking.id, "gate reference");
  const note = lookup(gates.notes, noteKey, "gate note");
  requireThat(ctx.actor.name !== note.operator, "independent-review",
    "reviewer also issued measurement", 403);
  const evidence = fingerprint(input.evidence);
  requireThat(evidence !== note.evidence, "independent-evidence",
    "disposition evidence repeats the gate note");
  const bays = new Set(chainFor(custody, booking.id)
    .filter(segment => segment.kind === "bay").map(segment => segment.ref));
  requireThat(!Object.values(cold.reports).some(item => bays.has(item.bay) && item.evidence === evidence),
    "independent-evidence", "disposition evidence repeats a device report");
  if (outcome === "release" || outcome === "accepted") {
    requireThat(assessment.status === "within",
      assessment.status === "incomplete" ? "quality-evidence-incomplete" : "quality-exceeded", booking.id);
  }
  if (outcome === "return") {
    requireThat(!yard.byBooking[booking.id] && !yard.stayByBooking[booking.id], "cargo-staged",
      "remove the cargo from its current bay first");
  }
  const body = {
    id: key, booking: booking.id, outcome, token, status: assessment.status,
    exposureMs: assessment.exposureMs, gapMs: assessment.gapMs, evidence,
    reason: text(input.reason, "disposition reason"), reviewer: ctx.actor.name, at: ctx.now,
    supersedes: cold.quality.byBooking[booking.id],
  };
  const disposition = { ...body, hash: digest(body) };
  cold.quality.records[key] = disposition;
  cold.quality.byBooking[booking.id] = key;
  if (outcome === "return") {
    const refusalBody = {
      booking: booking.id, slot: slot.id, note: note.hash, reason: body.reason,
      evidence, actor: ctx.actor.name, at: ctx.now,
    };
    refusals[booking.id] = { ...refusalBody, hash: digest(refusalBody) };
    booking.state = "denied";
  }
  booking.revision = ctx.revision;
  return disposition;
}

export function tempStatus(cold: ColdChain, custody: Custody, bookings: Bookings, slots: Slots,
  input: Data, ctx: Context) {
  allow(ctx.actor, "carrier", "planner", "gate", "clerk", "receiver", "finance");
  fields(input, ["booking"]);
  const booking = lookup(bookings, id(input.booking, "booking"), "booking");
  const slot = lookup(slots, booking.slot, "slot");
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, booking.carrier);
  }
  if (ctx.actor.role === "gate") {
    scoped(ctx.actor, slot.origin);
  }
  if (ctx.actor.role === "clerk" || ctx.actor.role === "receiver") {
    const dispatched = booking.state === "departed" || booking.state === "received";
    const accessible = (ctx.actor.role === "clerk" && ctx.actor.scope === slot.origin)
      || (dispatched && ctx.actor.scope === slot.destination);
    requireThat(accessible, "forbidden-scope", booking.id, 403);
  }
  const assessment = booking.temp ? assess(cold, custody, booking, ctx.now) : undefined;
  return {
    booking: booking.id,
    terms: booking.temp,
    custody: chainFor(custody, booking.id),
    assessment,
    disposition: currentDisposition(cold, booking.id),
    todo: temperatureTodo(cold, custody, booking, ctx.now),
    token: assessment ? assessmentToken(booking, assessment) : undefined,
  };
}
