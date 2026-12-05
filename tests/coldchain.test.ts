import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Session, blocked } from "./session.js";
import { base, carrier, clerk, evidence, finance, gate, planner } from "../src/operations/fixtures.js";
import { inspectState } from "../src/ledger/audit.js";
import type { Manifest } from "../src/terminal/manifests.js";
import type { Bill } from "../src/finance/settlement.js";
import type { Statement } from "../src/finance/statements.js";

const destClerk = { ...clerk, scope: "vientiane" };

function open(t: { after: (f: () => void) => void }) {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  s.command(planner, "yard.open", { id: "cold-two", terminal: "kunming", capacity: 4, chilled: true });
  return { s, revision: slot.revision };
}

test("停冷移仓保留暴露证据，补齐读数后独立复核放行，保管时段衔接", t => {
  const { s, revision } = open(t);
  const vaccine = s.book("vaccine", 300, 1, "chilled");
  const tools = s.book("tools", 200, 1);
  const icecream = s.book("icecream", 100, 1, "chilled");
  s.now = base + 500;
  const weighed = s.weigh("vaccine", vaccine.revision, 300, 1);
  s.approve("vaccine", weighed);
  s.place("vaccine", weighed.result);
  const toolsNote = s.weigh("tools", tools.revision, 200, 1);
  s.approve("tools", toolsNote);
  s.now = base + 1_000;
  s.fail("cold");
  s.now = base + 1_500;
  const moved = s.relocate("vaccine", "cold-two");
  assert.equal(moved.result.bay, "cold-two");
  s.now = base + 1_600;
  s.place("tools", toolsNote.result, "cold");
  const iceNote = s.weigh("icecream", icecream.revision, 100, 1);
  blocked(() => s.place("icecream", iceNote.result, "cold"), "bay-outage");
  s.command(clerk, "gate.deny", { booking: "icecream", revision: iceNote.revision,
    note: iceNote.result.hash, reason: "停冷期间无法冷藏暂存", evidence: evidence("b") });
  s.now = base + 2_000;
  s.recover("cold");
  s.now = base + 2_500;
  s.report("cold", "primary", [{ from: base + 1_000, to: base + 1_300, celsius: 2 }], "e");
  const partial = s.temp("vaccine");
  assert.equal(partial.assessment?.status, "incomplete");
  assert.equal(partial.assessment?.gapMs, 200);
  assert.equal(partial.todo, true);
  blocked(() => s.dispose("vaccine", partial.token!, "release"), "quality-evidence-incomplete");
  s.now = base + 3_000;
  s.report("cold", "backup", [{ from: base + 1_000, to: base + 1_500, celsius: 3 }], "f");
  const complete = s.temp("vaccine");
  assert.equal(complete.assessment?.status, "within");
  assert.equal(complete.assessment?.exposureMs, 0);
  blocked(() => s.dispose("vaccine", partial.token!, "release"), "quality-assessment-stale");
  blocked(() => s.dispose("vaccine", complete.token!, "release", clerk, "a"), "independent-evidence");
  blocked(() => s.dispose("vaccine", complete.token!, "release", clerk, "f"), "independent-evidence");
  const released = s.dispose("vaccine", complete.token!, "release");
  assert.equal(s.temp("vaccine").todo, false);
  const preview = s.query<{ problems: object[] }>(clerk, "manifest.preview", { slot: "slot-one" });
  assert.equal(preview.problems.length, 0);
  s.now = base + 8_000;
  s.platform("vaccine");
  const manifest = s.depart(revision).result;
  assert.deepEqual(manifest.rows.map(row => row.booking), ["tools", "vaccine"]);
  assert.deepEqual(manifest.omissions.map(row => [row.booking, row.outcome]), [["icecream", "denied"]]);
  const chain = s.temp("vaccine").custody;
  assert.deepEqual(chain.map(segment => segment.kind), ["bay", "bay", "platform", "loading"]);
  assert.deepEqual(chain.map(segment => segment.from), [base + 500, base + 1_500, base + 8_000, base + 8_000]);
  assert.deepEqual(chain.map(segment => segment.to ?? null),
    [base + 1_500, base + 8_000, base + 8_000, base + 8_000]);
  assert.equal(chain[3]?.ref, manifest.id);
  const asCarrier = s.temp("vaccine", carrier);
  assert.deepEqual(asCarrier.terms, { min: 0, max: 4, maxExposureMs: 1_800_000 });
  s.receive(manifest, "vaccine", 300, 1);
  s.receive(manifest, "tools", 200, 1);
  assert.equal(s.temp("vaccine").todo, false);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("重叠设备报告不重复计算超温时长，超预算只能退运", t => {
  const { s, revision } = open(t);
  const spice = s.book("spice", 150, 1, "chilled", undefined, undefined,
    { min: 0, max: 4, maxExposureMs: 900 });
  s.now = base + 500;
  const note = s.weigh("spice", spice.revision, 150, 1);
  s.approve("spice", note);
  s.place("spice", note.result);
  s.now = base + 1_000;
  s.fail("cold");
  blocked(() => s.fail("cold"), "outage-active");
  blocked(() => s.command(clerk, "cooling.fail", { id: "dry-outage", bay: "dry", at: s.now }),
    "bay-not-chilled");
  s.now = base + 2_000;
  s.recover("cold");
  blocked(() => s.recover("cold"), "outage-not-active");
  s.now = base + 2_100;
  blocked(() => s.report("cold", "d1", [{ from: base + 1_000, to: base + 1_400, celsius: 8 },
    { from: base + 1_300, to: base + 1_600, celsius: 8 }]), "span-overlap");
  s.report("cold", "d1", [{ from: base + 1_000, to: base + 1_600, celsius: 8 }], "d");
  s.now = base + 2_200;
  s.report("cold", "d2", [{ from: base + 1_200, to: base + 2_000, celsius: 9 }], "e");
  const view = s.temp("spice");
  assert.equal(view.assessment?.exposureMs, 1_000);
  assert.equal(view.assessment?.gapMs, 0);
  assert.equal(view.assessment?.status, "exceeded");
  blocked(() => s.dispose("spice", view.token!, "release"), "quality-exceeded");
  blocked(() => s.dispose("spice", view.token!, "return"), "cargo-staged");
  const placed = s.store.query(state => state.yard.placements[state.yard.byBooking.spice!]!);
  s.command(gate, "yard.remove", { id: placed.id, hash: placed.hash, reason: "退运前出库" });
  s.dispose("spice", view.token!, "return");
  assert.equal(s.store.query(state => state.bookings.spice?.state), "denied");
  s.now = base + 8_000;
  const manifest = s.depart(revision).result;
  assert.deepEqual(manifest.omissions.map(row => [row.booking, row.outcome]), [["spice", "denied"]]);
  const current = s.store.query(state => state.bookings.spice!);
  const bill = s.command<Bill>(finance, "bill.issue", { id: "spice-bill", booking: "spice",
    revision: current.revision });
  assert.deepEqual(bill.result.lines, [{ basis: "denial", cents: 800 }]);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("清单发布后迟到报告不改实发，回执不清温控待办，目的站确认后出账", t => {
  const { s, revision } = open(t);
  const milk = s.book("milk", 200, 1, "chilled", undefined, undefined,
    { min: 0, max: 4, maxExposureMs: 300 });
  s.now = base + 500;
  const note = s.weigh("milk", milk.revision, 200, 1);
  s.approve("milk", note);
  s.place("milk", note.result);
  const manifest = s.depart(revision).result;
  const receipt = s.receive(manifest, "milk", 200, 1);
  assert.equal(s.store.query(state => state.bookings.milk?.state), "received");
  s.now = base + 9_500;
  s.command(clerk, "cooling.fail", { id: "late-outage", bay: "cold", at: base + 1_000 });
  s.command(clerk, "cooling.recover", { bay: "cold", at: base + 2_000 });
  const pending = s.temp("milk", destClerk);
  assert.equal(pending.assessment?.affected, true);
  assert.equal(pending.assessment?.status, "incomplete");
  assert.equal(pending.todo, true);
  blocked(() => s.command(finance, "bill.issue", { id: "milk-bill", booking: "milk",
    revision: receipt.revision }), "quality-pending");
  const board = s.query<{ actions: Record<string, { count: number }> }>(planner,
    "handover.board", { slot: "slot-one" });
  assert.equal(board.actions.needQuality?.count, 1);
  s.now = base + 9_600;
  s.report("cold", "backup", [{ from: base + 1_000, to: base + 2_000, celsius: 2 }], "f");
  const settled = s.temp("milk", destClerk);
  assert.equal(settled.assessment?.status, "within");
  assert.equal(settled.todo, true);
  blocked(() => s.dispose("milk", settled.token!, "accepted"), "forbidden-scope");
  s.dispose("milk", settled.token!, "accepted", destClerk);
  assert.equal(s.temp("milk", destClerk).todo, false);
  const after = s.store.query(state => state.bookings.milk!);
  const bill = s.command<Bill>(finance, "bill.issue", { id: "milk-bill", booking: "milk",
    revision: after.revision });
  assert.equal(bill.result.total, 3_510);
  const view = s.query<{ manifest: Manifest }>(clerk, "manifest.status", { id: manifest.id });
  assert.equal(view.manifest.hash, manifest.hash);
  assert.equal(view.manifest.total.kg, 200);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("温控待办不拖累同承运人其他货出账，裁定后并入下期，冻结对账另查差异", t => {
  const { s, revision } = open(t);
  const alpha = s.book("alpha", 400, 1, "chilled");
  const beta = s.book("beta", 500, 1, "chilled");
  s.now = base + 500;
  const alphaNote = s.weigh("alpha", alpha.revision, 400, 1);
  s.approve("alpha", alphaNote);
  s.place("alpha", alphaNote.result, "cold");
  const betaNote = s.weigh("beta", beta.revision, 500, 1);
  s.approve("beta", betaNote);
  s.place("beta", betaNote.result, "cold-two");
  const manifest = s.depart(revision).result;
  s.receive(manifest, "alpha", 400, 1);
  const betaReceipt = s.receive(manifest, "beta", 500, 1);
  s.now = base + 9_500;
  s.command(clerk, "cooling.fail", { id: "late-outage", bay: "cold", at: base + 1_000 });
  s.command(clerk, "cooling.recover", { bay: "cold", at: base + 2_000 });
  s.report("cold", "backup", [{ from: base + 1_000, to: base + 2_000, celsius: 3 }], "f");
  assert.equal(s.temp("alpha").todo, true);
  assert.equal(s.temp("beta").todo, false);
  const alphaRevision = s.store.query(state => state.bookings.alpha!.revision);
  blocked(() => s.command(finance, "bill.issue", { id: "alpha-bill", booking: "alpha",
    revision: alphaRevision }), "quality-pending");
  s.command<Bill>(finance, "bill.issue", { id: "beta-bill", booking: "beta", revision: betaReceipt.revision });
  s.now = base + 9_600;
  const period = { carrier: carrier.scope, from: base, to: base + 9_500 };
  const preview = s.query<{ token: string; held: string[]; unbilled: string[] }>(finance,
    "statement.preview", period);
  assert.deepEqual(preview.held, ["alpha"]);
  assert.deepEqual(preview.unbilled, []);
  const main = s.command<Statement>(finance, "statement.issue", { ...period, id: "main",
    token: preview.token });
  assert.deepEqual(main.result.items.map(row => row.booking), ["beta"]);
  assert.equal(main.result.due, 3_795);
  s.now = base + 9_700;
  const settled = s.temp("alpha", destClerk);
  s.dispose("alpha", settled.token!, "accepted", destClerk);
  const alphaNow = s.store.query(state => state.bookings.alpha!);
  s.command<Bill>(finance, "bill.issue", { id: "alpha-bill", booking: "alpha", revision: alphaNow.revision });
  s.now = base + 20_000;
  const second = { carrier: carrier.scope, from: base + 9_500, to: base + 20_000 };
  const carry = s.query<{ token: string; items: { booking: string }[] }>(finance,
    "statement.preview", second);
  assert.deepEqual(carry.items.map(row => row.booking), ["alpha"]);
  s.command(finance, "statement.issue", { ...second, id: "second", token: carry.token });
  const betaBill = s.store.query(state => state.ledger.bills["beta-bill"]!);
  s.now = base + 21_000;
  s.command({ ...finance, name: "finance-reviewer" }, "bill.credit", { id: "credit",
    bill: "beta-bill", hash: betaBill.hash, cents: 100, reason: "到站卸货延时", evidence: evidence("c") });
  const later = s.query<{ items: { booking: string; frozenDue: number; due: number;
    laterCredits: { id: string }[] }[]; resolved: { booking: string }[]; pending: string[] }>(
    carrier, "statement.later", { id: "main" });
  const betaRow = later.items.find(row => row.booking === "beta")!;
  assert.equal(betaRow.frozenDue, 3_795);
  assert.equal(betaRow.due, 3_695);
  assert.deepEqual(betaRow.laterCredits.map(credit => credit.id), ["credit"]);
  assert.deepEqual(later.resolved.map(row => row.booking), ["alpha"]);
  assert.deepEqual(later.pending, []);
  const frozen = s.query<{ statement: Statement }>(carrier, "statement.get", { id: "main" });
  assert.equal(frozen.statement.due, 3_795);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("迟到报告推翻放行结论，目的站改判责任，冻结对账后另查责任与差额", t => {
  const { s, revision } = open(t);
  const juice = s.book("juice", 200, 1, "chilled", undefined, undefined,
    { min: 0, max: 4, maxExposureMs: 300 });
  s.now = base + 500;
  const note = s.weigh("juice", juice.revision, 200, 1);
  s.approve("juice", note);
  s.place("juice", note.result);
  s.now = base + 1_000;
  s.fail("cold");
  s.now = base + 1_500;
  s.recover("cold");
  s.now = base + 2_000;
  s.report("cold", "primary", [{ from: base + 1_000, to: base + 1_500, celsius: 2 }], "e");
  s.now = base + 8_000;
  blocked(() => s.depart(revision), "quality-review-pending");
  const preview = s.query<{ problems: { booking: string; blocker: string }[] }>(clerk,
    "manifest.preview", { slot: "slot-one" });
  assert.deepEqual(preview.problems.map(row => [row.booking, row.blocker]), [["juice", "quality"]]);
  const releaseView = s.temp("juice");
  assert.equal(releaseView.assessment?.status, "within");
  s.dispose("juice", releaseView.token!, "release");
  const manifest = s.depart(revision).result;
  const receipt = s.receive(manifest, "juice", 200, 1);
  s.now = base + 9_400;
  const bill = s.command<Bill>(finance, "bill.issue", { id: "juice-bill", booking: "juice",
    revision: receipt.revision });
  assert.equal(bill.result.total, 3_510);
  s.now = base + 9_500;
  s.report("cold", "backup", [{ from: base + 1_000, to: base + 1_500, celsius: 9 }], "f");
  const reopened = s.temp("juice", destClerk);
  assert.equal(reopened.assessment?.status, "exceeded");
  assert.equal(reopened.assessment?.exposureMs, 500);
  assert.equal(reopened.todo, true);
  blocked(() => s.dispose("juice", reopened.token!, "accepted", destClerk), "quality-exceeded");
  s.dispose("juice", reopened.token!, "compromised", destClerk);
  s.now = base + 9_700;
  const period = { carrier: carrier.scope, from: base, to: base + 9_700 };
  const token = s.query<{ token: string }>(finance, "statement.preview", period).token;
  const main = s.command<Statement>(finance, "statement.issue", { ...period, id: "main", token });
  assert.equal(main.result.due, 3_510);
  s.now = base + 9_750;
  s.report("cold", "audit-truck", [{ from: base + 1_500, to: base + 1_600, celsius: 9 }], "d");
  const again = s.temp("juice", destClerk);
  assert.equal(again.assessment?.exposureMs, 600);
  assert.equal(again.todo, true);
  s.dispose("juice", again.token!, "compromised", destClerk);
  s.now = base + 9_850;
  s.command({ ...finance, name: "finance-reviewer" }, "bill.credit", { id: "liability",
    bill: "juice-bill", hash: bill.result.hash, cents: 200, reason: "停冷超温责任", evidence: evidence("c") });
  const later = s.query<{ items: { frozenDue: number; due: number; laterCredits: { id: string }[];
    quality?: { outcome: string } }[] }>(finance, "statement.later", { id: "main" });
  assert.equal(later.items[0]?.frozenDue, 3_510);
  assert.equal(later.items[0]?.due, 3_310);
  assert.deepEqual(later.items[0]?.laterCredits.map(credit => credit.id), ["liability"]);
  assert.equal(later.items[0]?.quality?.outcome, "compromised");
  const frozen = s.query<{ statement: Statement }>(carrier, "statement.get", { id: "main" });
  assert.equal(frozen.statement.due, 3_510);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("预约时约定温区与允许暴露时长，常温货不接受温控条件", t => {
  const { s } = open(t);
  blocked(() => s.query(carrier, "booking.estimate",
    { slot: "slot-one", load: { kg: 100, units: 1 }, kind: "chilled" }), "invalid-object");
  blocked(() => s.book("inverted", 100, 1, "chilled", undefined, undefined,
    { min: 4, max: 4, maxExposureMs: 0 }), "invalid-zone");
  blocked(() => {
    const terms = { slot: "slot-one", load: { kg: 100, units: 1 }, kind: "dry",
      temp: { min: 0, max: 4, maxExposureMs: 0 } };
    s.query(carrier, "booking.estimate", terms);
  }, "temp-not-applicable");
  const booked = s.book("frozen", 100, 1, "chilled", undefined, undefined,
    { min: -25, max: -18, maxExposureMs: 600_000 });
  assert.deepEqual(booked.result.temp, { min: -25, max: -18, maxExposureMs: 600_000 });
  const view = s.temp("frozen", carrier);
  assert.deepEqual(view.terms, { min: -25, max: -18, maxExposureMs: 600_000 });
  assert.equal(view.assessment?.affected, false);
  assert.equal(view.todo, false);
});

test("待办未清不得上月台，月台可移回仓位再继续装车", t => {
  const { s, revision } = open(t);
  const goods = s.book("goods", 120, 1, "chilled");
  s.now = base + 500;
  const note = s.weigh("goods", goods.revision, 120, 1);
  s.approve("goods", note);
  s.place("goods", note.result);
  s.now = base + 1_000;
  s.fail("cold");
  s.now = base + 1_500;
  s.recover("cold");
  blocked(() => s.platform("goods"), "quality-review-pending");
  s.report("cold", "primary", [{ from: base + 1_000, to: base + 1_500, celsius: 3 }], "e");
  const view = s.temp("goods");
  s.dispose("goods", view.token!, "release");
  s.now = base + 2_000;
  s.platform("goods");
  const back = s.relocate("goods", "cold-two");
  assert.equal(back.result.bay, "cold-two");
  assert.deepEqual(s.temp("goods").custody.map(segment => segment.kind), ["bay", "platform", "bay"]);
  s.platform("goods");
  s.now = base + 8_000;
  const manifest = s.depart(revision).result;
  assert.deepEqual(manifest.rows.map(row => row.booking), ["goods"]);
  const chain = s.temp("goods").custody;
  assert.deepEqual(chain.map(segment => segment.kind), ["bay", "platform", "bay", "platform", "loading"]);
  assert.equal(chain.at(-1)?.ref, manifest.id);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});
