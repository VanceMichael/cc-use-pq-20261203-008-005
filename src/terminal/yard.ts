import type { Slots } from "../booking/calendar.js";
import type { Bookings } from "../booking/reservations.js";
import type { GateBook } from "./gates.js";
import { gateNote } from "./gates.js";
import { activeOutage, temperatureTodo } from "./coldchain.js";
import type { ColdChain } from "./coldchain.js";
import { closeSegment, handover, openSegment } from "./custody.js";
import type { Custody } from "./custody.js";
import { allow, available, digest, fields, id, integer, lookup, requireThat, scoped, sum, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface Bay {
  id: string;
  terminal: string;
  capacity: number;
  chilled: boolean;
}

export interface Placement {
  id: string;
  booking: string;
  slot: string;
  bay: string;
  units: number;
  measurement: string;
  placedAt: number;
  placedBy: string;
  hash: string;
  removed?: {
    at: number;
    by: string;
    reason: string;
  };
}

export interface PlatformStay {
  id: string;
  booking: string;
  terminal: string;
  units: number;
  measurement: string;
  from: number;
  by: string;
  to?: number;
  hash: string;
}

export interface Yard {
  bays: Record<string, Bay>;
  placements: Record<string, Placement>;
  byBooking: Record<string, string>;
  stays: Record<string, PlatformStay>;
  stayByBooking: Record<string, string>;
}

export function registerBay(yard: Yard, input: Data, ctx: Context): Bay {
  allow(ctx.actor, "planner");
  fields(input, ["id", "terminal", "capacity", "chilled"]);
  const key = id(input.id);
  available(yard.bays, key, "bay");
  requireThat(typeof input.chilled === "boolean", "invalid-refrigeration", "chilled must be boolean", 400);
  const bay = {
    id: key,
    terminal: id(input.terminal, "terminal"),
    capacity: integer(input.capacity, "handling units", 1, 5000),
    chilled: input.chilled,
  };
  yard.bays[key] = bay;
  return bay;
}

function occupancy(yard: Yard, bay: string) {
  return Object.values(yard.placements).filter(item => item.bay === bay && !item.removed);
}

export function place(yard: Yard, gates: GateBook, bookings: Bookings, slots: Slots, cold: ColdChain,
  custody: Custody, input: Data, ctx: Context) {
  allow(ctx.actor, "gate");
  fields(input, ["id", "booking", "bay", "measurement"]);
  const key = id(input.id);
  available(yard.placements, key, "placement");
  const booking = lookup(bookings, id(input.booking), "booking");
  requireThat(booking.state === "present" || booking.state === "ready", "placement-state", booking.id);
  requireThat(!yard.byBooking[booking.id] && !yard.stayByBooking[booking.id], "already-staged", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  const bay = lookup(yard.bays, id(input.bay), "bay");
  requireThat(bay.terminal === slot.origin, "wrong-terminal", bay.id);
  requireThat(booking.kind !== "chilled" || bay.chilled, "bay-too-warm", bay.id);
  requireThat(booking.kind !== "chilled" || !activeOutage(cold, bay.id), "bay-outage", bay.id);
  const note = gateNote(gates, booking.id);
  requireThat(input.measurement === note.hash, "gate-version", note.id);
  const load = sum(occupancy(yard, bay.id).map(item => item.units));
  requireThat(sum([load, note.load.units]) <= bay.capacity, "bay-full", bay.id);
  const terms = { id: key, booking: booking.id, slot: slot.id, bay: bay.id,
    units: note.load.units, measurement: note.hash, placedAt: ctx.now, placedBy: ctx.actor.name };
  const placement = { ...terms, hash: digest(terms) };
  yard.placements[key] = placement;
  yard.byBooking[booking.id] = key;
  openSegment(custody, booking.id, "bay", bay.id, ctx.now);
  return placement;
}

function remove(yard: Yard, custody: Custody, item: Placement, ctx: Context, reason: string): Placement {
  item.removed = { at: ctx.now, by: ctx.actor.name, reason };
  delete yard.byBooking[item.booking];
  closeSegment(custody, item.booking, ctx.now);
  return item;
}

export function clearBay(yard: Yard, custody: Custody, input: Data, ctx: Context) {
  allow(ctx.actor, "gate");
  fields(input, ["id", "hash", "reason"]);
  const item = lookup(yard.placements, id(input.id), "placement");
  scoped(ctx.actor, lookup(yard.bays, item.bay, "bay").terminal);
  requireThat(!item.removed && item.hash === input.hash, "placement-version", item.id);
  return remove(yard, custody, item, ctx, text(input.reason, "removal reason"));
}

export function moveBay(yard: Yard, bookings: Bookings, slots: Slots, cold: ColdChain, custody: Custody,
  input: Data, ctx: Context) {
  allow(ctx.actor, "gate");
  fields(input, ["id", "booking", "to", "reason"]);
  const key = id(input.id);
  available(yard.placements, key, "placement");
  const booking = lookup(bookings, id(input.booking), "booking");
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  const bay = lookup(yard.bays, id(input.to, "target bay"), "bay");
  requireThat(bay.terminal === slot.origin, "wrong-terminal", bay.id);
  requireThat(booking.kind !== "chilled" || bay.chilled, "bay-too-warm", bay.id);
  requireThat(booking.kind !== "chilled" || !activeOutage(cold, bay.id), "bay-outage", bay.id);
  const reason = text(input.reason, "move reason");
  let units: number;
  let measurement: string;
  const currentKey = yard.byBooking[booking.id];
  const stayKey = yard.stayByBooking[booking.id];
  if (currentKey) {
    const current = lookup(yard.placements, currentKey, "placement");
    requireThat(!current.removed, "placement-version", booking.id);
    requireThat(current.bay !== bay.id, "same-bay", bay.id, 400);
    units = current.units;
    measurement = current.measurement;
    remove(yard, custody, current, ctx, reason);
  } else {
    requireThat(stayKey, "cargo-not-staged", booking.id);
    const stay = lookup(yard.stays, stayKey!, "platform stay");
    requireThat(!stay.to, "placement-version", booking.id);
    units = stay.units;
    measurement = stay.measurement;
    stay.to = ctx.now;
    delete yard.stayByBooking[booking.id];
    closeSegment(custody, booking.id, ctx.now);
  }
  const load = sum(occupancy(yard, bay.id).map(item => item.units));
  requireThat(sum([load, units]) <= bay.capacity, "bay-full", bay.id);
  const terms = { id: key, booking: booking.id, slot: slot.id, bay: bay.id,
    units, measurement, placedAt: ctx.now, placedBy: ctx.actor.name };
  const placement = { ...terms, hash: digest(terms) };
  yard.placements[key] = placement;
  yard.byBooking[booking.id] = key;
  openSegment(custody, booking.id, "bay", bay.id, ctx.now);
  return placement;
}

export function toPlatform(yard: Yard, bookings: Bookings, slots: Slots, cold: ColdChain, custody: Custody,
  input: Data, ctx: Context) {
  allow(ctx.actor, "gate");
  fields(input, ["id", "booking"]);
  const key = id(input.id);
  available(yard.stays, key, "platform stay");
  const booking = lookup(bookings, id(input.booking), "booking");
  requireThat(booking.state === "ready", "placement-state", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  requireThat(!temperatureTodo(cold, custody, booking, ctx.now), "quality-review-pending", booking.id);
  const currentKey = yard.byBooking[booking.id];
  requireThat(currentKey, "cargo-not-staged", booking.id);
  const current = lookup(yard.placements, currentKey!, "placement");
  requireThat(!current.removed, "placement-version", booking.id);
  remove(yard, custody, current, ctx, "platform");
  const body = { id: key, booking: booking.id, terminal: slot.origin, units: current.units,
    measurement: current.measurement, from: ctx.now, by: ctx.actor.name };
  const stay = { ...body, hash: digest(body) };
  yard.stays[key] = stay;
  yard.stayByBooking[booking.id] = key;
  openSegment(custody, booking.id, "platform", key, ctx.now);
  return stay;
}

export function staged(yard: Yard, booking: string, measurement: string): Placement {
  const key = yard.byBooking[booking];
  requireThat(key, "cargo-not-staged", booking);
  const item = lookup(yard.placements, key, "placement");
  requireThat(!item.removed && item.measurement === measurement, "placement-version", booking);
  return item;
}

export function loadTrain(yard: Yard, custody: Custody,
  rows: ReadonlyArray<{ booking: string; measurement: string }>, manifest: string, ctx: Context) {
  return rows.map(row => {
    const stayKey = yard.stayByBooking[row.booking];
    if (stayKey) {
      const stay = lookup(yard.stays, stayKey, "platform stay");
      requireThat(!stay.to && stay.measurement === row.measurement, "placement-version", row.booking);
      stay.to = ctx.now;
      delete yard.stayByBooking[row.booking];
      handover(custody, row.booking, manifest, ctx.now);
      return stay;
    }
    const item = staged(yard, row.booking, row.measurement);
    remove(yard, custody, item, ctx, "departed");
    handover(custody, row.booking, manifest, ctx.now);
    return item;
  });
}

export function preventStagedChange(yard: Yard, key: string) {
  requireThat(!yard.byBooking[key] && !yard.stayByBooking[key], "cargo-staged",
    "remove the cargo from its current bay first");
}

export function bayStatus(yard: Yard, input: Data, ctx: Context) {
  allow(ctx.actor, "gate", "clerk", "planner");
  fields(input, ["id"]);
  const bay = lookup(yard.bays, id(input.id), "bay");
  if (ctx.actor.role !== "planner") {
    scoped(ctx.actor, bay.terminal);
  }
  const items = occupancy(yard, bay.id).sort((a, b) => a.placedAt - b.placedAt || a.id.localeCompare(b.id));
  return { bay, items, remaining: bay.capacity - sum(items.map(item => item.units)) };
}

export function yardIssues(yard: Yard, bookings: Bookings, gates: GateBook): string[] {
  const issues: string[] = [];
  for (const bay of Object.values(yard.bays)) {
    if (sum(occupancy(yard, bay.id).map(item => item.units)) > bay.capacity) {
      issues.push(bay.id);
    }
  }
  const gateHashes = new Map(Object.values(gates.notes).map(note => [note.hash, note]));
  for (const entry of Object.values(yard.placements)) {
    const { hash, removed, ...material } = entry;
    const matched = gateHashes.get(entry.measurement);
    const linked = yard.byBooking[entry.booking] === entry.id;
    const booking = bookings[entry.booking];
    if (digest(material) !== hash || !matched || matched.booking !== entry.booking
      || matched.load.units !== entry.units || !booking || !yard.bays[entry.bay] || linked === Boolean(removed)) {
      issues.push(entry.id);
    }
  }
  for (const stay of Object.values(yard.stays)) {
    const { hash, to, ...material } = stay;
    const linked = yard.stayByBooking[stay.booking] === stay.id;
    if (digest(material) !== hash || !bookings[stay.booking] || linked !== (to === undefined)
      || (linked && yard.byBooking[stay.booking] !== undefined)) {
      issues.push(stay.id);
    }
  }
  return issues;
}
