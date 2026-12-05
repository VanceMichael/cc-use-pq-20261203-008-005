import { requireThat } from "../rules.js";
import type { Yard } from "./yard.js";
import type { Manifests } from "./manifests.js";

export type CustodyKind = "bay" | "platform" | "loading";

export interface CustodySegment {
  kind: CustodyKind;
  ref: string;
  from: number;
  to?: number;
}

export type Custody = Record<string, CustodySegment[]>;

export function chainFor(custody: Custody, booking: string): CustodySegment[] {
  return custody[booking] ?? [];
}

export function openSegment(custody: Custody, booking: string, kind: CustodyKind, ref: string, at: number): void {
  const chain = custody[booking] ??= [];
  const last = chain.at(-1);
  requireThat(!last || last.to !== undefined, "custody-segment-open", booking, 500);
  requireThat(!last || last.to! <= at, "custody-order", booking, 500);
  chain.push({ kind, ref, from: at });
}

export function closeSegment(custody: Custody, booking: string, at: number): void {
  const last = (custody[booking] ?? []).at(-1);
  requireThat(last && last.to === undefined && last.from <= at, "custody-segment-missing", booking, 500);
  last!.to = at;
}

export function handover(custody: Custody, booking: string, manifest: string, at: number): void {
  const chain = custody[booking] ?? [];
  const last = chain.at(-1);
  requireThat(last && last.kind !== "loading", "custody-segment-missing", booking, 500);
  if (last!.to === undefined) {
    last!.to = at;
  }
  requireThat(last!.to === at, "custody-order", booking, 500);
  chain.push({ kind: "loading", ref: manifest, from: at, to: at });
}

export function custodyIssues(custody: Custody, yard: Yard, manifests: Manifests): string[] {
  const issues: string[] = [];
  for (const [booking, chain] of Object.entries(custody)) {
    chain.forEach((segment, index) => {
      const next = chain[index + 1];
      if ((segment.to !== undefined && segment.to < segment.from)
        || (next && (segment.to === undefined || next.from < segment.to))) {
        issues.push(booking);
      }
    });
    const placements = Object.values(yard.placements).filter(item => item.booking === booking);
    for (const placement of placements) {
      const matched = chain.some(segment => segment.kind === "bay" && segment.ref === placement.bay
        && segment.from === placement.placedAt && segment.to === placement.removed?.at);
      if (!matched) {
        issues.push(placement.id);
      }
    }
    for (const segment of chain) {
      if (segment.kind === "bay") {
        const matched = placements.some(item => item.bay === segment.ref
          && item.placedAt === segment.from && item.removed?.at === segment.to);
        if (!matched) {
          issues.push(booking);
        }
      }
      if (segment.kind === "platform") {
        const stay = yard.stays[segment.ref];
        if (!stay || stay.booking !== booking || stay.from !== segment.from || stay.to !== segment.to) {
          issues.push(booking);
        }
      }
      if (segment.kind === "loading" && !manifests.items[segment.ref]) {
        issues.push(booking);
      }
    }
  }
  return issues;
}
