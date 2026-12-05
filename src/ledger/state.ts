import type { Slots } from "../booking/calendar.js";
import type { Bookings } from "../booking/reservations.js";
import type { PriceBooks } from "../finance/prices.js";
import type { Ledger } from "../finance/settlement.js";
import type { Statements } from "../finance/statements.js";
import type { GateBook, Refusals } from "../terminal/gates.js";
import type { Decisions } from "../terminal/clearance.js";
import type { Manifests } from "../terminal/manifests.js";
import type { Receiving } from "../terminal/receipts.js";
import type { Mailbox } from "../delivery/mailbox.js";
import { emptyColdChain } from "../terminal/coldchain.js";
import type { ColdChain } from "../terminal/coldchain.js";
import type { Custody } from "../terminal/custody.js";

import type { Yard } from "../terminal/yard.js";

export interface State {
  slots: Slots;
  bookings: Bookings;
  prices: PriceBooks;
  gates: GateBook;
  decisions: Decisions;
  refusals: Refusals;
  manifests: Manifests;
  receiving: Receiving;
  ledger: Ledger;
  statements: Statements;
  mailbox: Mailbox;
  yard: Yard;
  custody: Custody;
  cold: ColdChain;
}

export function emptyState(): State {
  return {
    slots: {},
    bookings: {},
    prices: {},
    gates: { notes: {}, byBooking: {} },
    decisions: { records: {}, byBooking: {} },
    refusals: {},
    manifests: { items: {}, bySlot: {} },
    receiving: { batches: {}, byBooking: {}, resolutions: {} },
    ledger: { bills: {}, byBooking: {}, credits: {} },
    statements: {},
    mailbox: {},
    yard: { bays: {}, placements: {}, byBooking: {}, stays: {}, stayByBooking: {} },
    custody: {},
    cold: emptyColdChain(),
  };
}
