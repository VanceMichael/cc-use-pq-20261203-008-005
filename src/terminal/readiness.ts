import type { Slot } from "../booking/calendar.js";
import type { Booking } from "../booking/reservations.js";
import { temperatureTodo } from "./coldchain.js";
import { allow, digest, fields, id, lookup, scoped, sum } from "../rules.js";
import type { Context, Data } from "../rules.js";
import type { State } from "../ledger/state.js";

type Blocker = "inspection" | "placement" | "seal-conflict" | "quality";
type Stage = "waiting" | "prepared" | "excluded" | "blocked";

interface Candidate {
  booking: string;
  version: number;
  stage: Stage;
  blocker?: Blocker;
  placement?: string;
  clearance?: string;
  seal?: string;
  kg?: number;
  units?: number;
}

function inspectCandidate(state: State, booking: Booking, now: number): Candidate {
  const body = { booking: booking.id, version: booking.revision };
  if (booking.state === "booked") {
    return { ...body, stage: "waiting" };
  }
  if (booking.state === "present") {
    return { ...body, stage: "blocked", blocker: "inspection" };
  }
  if (booking.state !== "ready") {
    return { ...body, stage: "excluded" };
  }
  const note = state.gates.notes[state.gates.byBooking[booking.id] ?? ""];
  const approval = state.decisions.records[state.decisions.byBooking[booking.id] ?? ""];
  if (!note || approval?.measurement !== note.hash || approval.result !== "approve") {
    return { ...body, stage: "blocked", blocker: "inspection" };
  }
  const placement = state.yard.placements[state.yard.byBooking[booking.id] ?? ""];
  const stay = state.yard.stays[state.yard.stayByBooking[booking.id] ?? ""];
  const stagedHash = placement && !placement.removed && placement.measurement === note.hash ? placement.hash
    : stay && !stay.to && stay.measurement === note.hash ? stay.hash : undefined;
  if (!stagedHash) {
    return { ...body, stage: "blocked", blocker: "placement" };
  }
  if (temperatureTodo(state.cold, state.custody, booking, now)) {
    return { ...body, stage: "blocked", blocker: "quality" };
  }
  return { ...body, stage: "prepared", clearance: approval.hash, placement: stagedHash,
    seal: note.seal, kg: note.load.kg, units: note.load.units };
}

function applyConflicts(rows: Candidate[]) {
  const sealCounts = new Map<string, number>();
  for (const row of rows) {
    if (row.seal) {
      sealCounts.set(row.seal, (sealCounts.get(row.seal) ?? 0) + 1);
    }
  }
  return rows.map(row => row.seal && sealCounts.get(row.seal)! > 1
    ? { ...row, stage: "blocked" as const, blocker: "seal-conflict" as const }
    : row);
}

export function preparation(state: State, slot: Slot, now: number) {
  const rows = applyConflicts(Object.values(state.bookings)
    .filter(item => item.slot === slot.id)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(item => inspectCandidate(state, item, now)));
  const prepared = rows.filter(row => row.stage === "prepared");
  const manifest = state.manifests.bySlot[slot.id];
  const problems = rows.filter(row => row.stage === "blocked");
  const load = { kg: sum(prepared.map(row => row.kg!)), units: sum(prepared.map(row => row.units!)) };
  const material = { slot: slot.id, revision: slot.revision, rows, load, manifest };
  return { ...material, token: digest(material), problems };
}

export function reviewDeparture(state: State, input: Data, ctx: Context) {
  allow(ctx.actor, "clerk", "planner");
  fields(input, ["slot"]);
  const slot = lookup(state.slots, id(input.slot), "slot");
  if (ctx.actor.role === "clerk") {
    scoped(ctx.actor, slot.origin);
  }
  const status = preparation(state, slot, ctx.now);
  const allowedAt = slot.departs;
  return { ...status, allowedAt, mayDepart: ctx.now >= allowedAt && slot.state !== "closed" && !status.problems.length };
}
