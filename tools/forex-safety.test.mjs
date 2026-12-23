// Offline only. Uses a synthetic bridge and a temporary state file, never a desk account.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AutoTradingController } from "../dist/forex/auto-controller.js";
import { ExecutionGateway } from "../dist/forex/execution-gateway.js";
import { OrderQueue } from "../dist/forex/order-queue.js";
import { PositionManager } from "../dist/forex/position-manager.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "desk-simulation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const controller = new AutoTradingController(path);
  const fake = {
    armed: true,
    rows: [],
    writes: [],
    risk: async () => ({ decision: "RISK_APPROVED", approved: true, volume: 0.1 }),
    async callTool(name, args) {
      switch (name) {
        case "mt5_get_open_positions":
          return { count: this.rows.length, positions: this.rows };
        case "mt5_get_market_snapshot":
          return { symbol: args.symbol, analysis_allowed: true };
        case "mt5_calculate_position_size":
          return this.risk();
        case "mt5_place_order":
          this.writes.push(args);
          if (this.uncertain) return {};
          this.rows.push({ magic: 26051, symbol: args.symbol });
          return { placed: true };
        default:
          this.writes.push(args);
          throw new Error(`unexpected fake tool ${name}`);
      }
    },
  };
  const gateway = new ExecutionGateway(fake, () => fake.armed, controller);
  const queue = new OrderQueue(
    fake,
    () => fake.armed,
    gateway,
    () => controller.canAutoEntry(),
  );
  const signal = {
    at: new Date().toISOString(),
    symbol: "SIM",
    final: "BUY",
    status: "READY_TO_EXECUTE",
    entry: 10,
    stop_loss: 9,
    take_profit: [12],
    volume: 0.1,
  };
  return { path, controller, fake, gateway, queue, signal };
}

test("legacy permissions do not survive restart; emergency stop stays latched", (t) => {
  const { path } = fixture(t);
  writeFileSync(
    path,
    JSON.stringify({ autoEntry: true, autoPositionManagement: true, emergencyStop: false }),
  );
  const ctrl = new AutoTradingController(path);
  assert.deepEqual(ctrl.snapshot(), {
    autoEntry: false,
    autoPositionManagement: false,
    emergencyStop: false,
  });
  ctrl.setAutoEntry(true);
  ctrl.setAutoPositionManagement(true);
  assert.equal(new AutoTradingController(path).canAutoManage(), false);
  ctrl.setEmergencyStop(true);
  assert.equal(new AutoTradingController(path).canExecute(), false);
  ctrl.setEmergencyStop(false);
  assert.equal(ctrl.canAutoEntry(), false);
  assert.equal(ctrl.canAutoManage(), false);
  writeFileSync(path, "{bad");
  assert.equal(new AutoTradingController(path).canExecute(), false);
});

test("double confirmation and competing entries produce only one simulated write", async (t) => {
  const { queue, fake, signal } = fixture(t);
  const first = await queue.offer(signal);
  const second = await queue.offer({ ...signal, symbol: "SIM2" });
  const outcomes = await Promise.all([
    queue.confirm(first.id),
    queue.confirm(first.id),
    queue.confirm(second.id),
  ]);
  assert.equal(outcomes.filter((o) => o.status === "placed").length, 1);
  assert.equal(fake.writes.length, 1);
  assert.equal(fake.writes[0].entry_price, 10);
  assert.equal(queue.snapshot().pending.length, 0);
});

test("manual exposure, reduced volume, missing approval and lost permission all block entry", async (t) => {
  const { queue, fake, signal, controller } = fixture(t);
  const attempt = async () => {
    const order = await queue.offer(signal);
    assert.notEqual((await queue.confirm(order.id)).status, "placed");
  };
  fake.rows.push({ magic: 0 });
  await attempt();
  fake.rows = [];
  fake.risk = async () => ({ decision: "RISK_APPROVED", approved: true, volume: 0.01 });
  await attempt();
  fake.risk = async () => ({ decision: "RISK_APPROVED", volume: 1 });
  await attempt();
  fake.risk = async () => {
    controller.setEmergencyStop(true);
    controller.setEmergencyStop(false);
    return { decision: "RISK_APPROVED", approved: true, volume: 1 };
  };
  await attempt();
  fake.armed = false;
  await attempt();
  assert.equal(fake.writes.length, 0);
});

test("switching auto entry off during preflight blocks the automatic request", async (t) => {
  const { queue, fake, signal, controller } = fixture(t);
  controller.setAutoEntry(true);
  fake.risk = async () => {
    controller.setAutoEntry(false);
    return { decision: "RISK_APPROVED", approved: true, volume: 0.1 };
  };
  await queue.offer(signal);
  assert.equal(fake.writes.length, 0);
  assert.equal(queue.snapshot().outcomes[0].status, "failed");
});

test("unconfirmed writes stop automation and cannot be resubmitted", async (t) => {
  const { queue, controller, fake, signal } = fixture(t);
  fake.uncertain = true;
  const order = await queue.offer(signal);
  assert.equal((await queue.confirm(order.id)).status, "failed");
  assert.equal(controller.canExecute(), false);
  assert.equal((await queue.confirm(order.id)).status, "rejected");
  assert.equal(fake.writes.length, 1);
});

test("bad market data prevents evaluation; management never widens the protective stop", async (t) => {
  const { controller, fake, gateway } = fixture(t);
  fake.rows = [
    {
      ticket: 1,
      magic: 26051,
      symbol: "SIM",
      direction: "BUY",
      volume: 0.2,
      current_price: 11,
      stop_loss: 9,
      risk_known: true,
    },
  ];
  controller.setAutoPositionManagement(true);
  let evaluated = 0;
  const options = {
    mt5: fake,
    controller,
    gateway,
    audit: { append() {} },
    emit() {},
    budgetAvailable: () => true,
    async evaluate() {
      evaluated++;
      return { action: "MODIFY_SL", new_stop_loss: 8, reasons: "test" };
    },
  };
  await new PositionManager(options).sync();
  assert.equal(evaluated, 1);
  const call = fake.callTool.bind(fake);
  fake.callTool = (name, args) =>
    name === "mt5_get_market_snapshot" ? { analysis_allowed: false, symbol: "SIM" } : call(name, args);
  await new PositionManager(options).sync();
  assert.equal(evaluated, 1);
  assert.equal(fake.writes.length, 0);
});

test("transient suspension keeps operator intent and resumes; stop and restart never re-arm", (t) => {
  const { path, controller } = fixture(t);
  // Nothing armed by the operator: suspension/resume must not invent automation.
  assert.equal(controller.suspendAutomation('mt5-check-failed'), false);
  assert.equal(controller.resumeAutomation(), false);
  assert.equal(controller.canAutoEntry(), false);

  controller.setAutoEntry(true);
  controller.setAutoPositionManagement(true);
  assert.equal(controller.suspendAutomation('mt5-check-failed'), true);
  assert.equal(controller.canAutoEntry(), false);
  assert.equal(controller.canAutoManage(), false);
  assert.equal(controller.resumeAutomation(), true);
  assert.equal(controller.canAutoEntry(), true);
  assert.equal(controller.canAutoManage(), true);

  // Manual switch-off clears intent: a later suspension must not resurrect it.
  controller.setAutoEntry(false);
  controller.suspendAutomation('algo-off');
  assert.equal(controller.resumeAutomation(), true);
  assert.equal(controller.canAutoEntry(), false);
  assert.equal(controller.canAutoManage(), true);

  // Emergency stop clears intent; clearing the stop never re-arms.
  controller.setEmergencyStop(true);
  controller.setEmergencyStop(false);
  assert.equal(controller.resumeAutomation(), false);
  assert.equal(controller.canAutoEntry(), false);
  assert.equal(controller.canAutoManage(), false);

  // Restart latch unchanged: a fresh controller starts with automation off.
  controller.setAutoEntry(true);
  assert.equal(new AutoTradingController(path).canAutoEntry(), false);
});
