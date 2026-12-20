// Self-contained: the offline page embeds this exact function, without any Desk dependencies.
export function createSimulator() {
  type Side = "BUY" | "SELL";
  type Kind = "MARKET" | "LIMIT";
  type Order = { side: Side; kind: Kind; entry: number; sl: number; tp: number; lots: number };
  type Position = Order & { initialRisk: number; halfTaken: boolean };
  type Event = { action: string; side: Side; price: number; lots: number; pnl: number | null; total: number };

  // Synthetic USD contract: 1 lot = 1 BTC. Spread is already reflected in the two quotes.
  const fee = 10; // round-trip USD per lot, allocated to each exit
  const spread = 20;
  const maxDeviation = 250;
  const direction = (side: Side) => side === "BUY" ? 1 : -1;
  const cents = (n: number) => Math.round(n * 100);
  const round = (n: number) => cents(n) / 100;
  let bid = 90000;
  let realized = 0;
  let pending: Order | null = null;
  let position: Position | null = null;
  const journal: Event[] = [];
  const ask = () => round(bid + spread);
  const exitQuote = (side: Side) => side === "BUY" ? bid : ask();
  const capital = 10000;
  const riskLimit = () => Math.floor((cents(capital) + cents(realized)) / 100) / 100;
  // Round the reservation up, not down, to a full cent. No other exposure can coexist.
  const estimateRisk = (entry: number, sl: number, lots: number) =>
    Math.ceil((Math.abs(cents(entry) - cents(sl)) + cents(fee)) * cents(lots) / 100) / 100;

  function price(n: number | undefined): asserts n is number {
    if (typeof n !== "number" || !(n > 0 && n <= 1e9) || round(n) !== n) {
      throw new Error("Giá phải dương, tối đa 1 tỷ USD và có tối đa 2 số lẻ.");
    }
  }

  function record(action: string, order: Order, level: number, pnl: number | null = null) {
    journal.push({ action, side: order.side, price: level, lots: order.lots, pnl, total: realized });
  }

  function profit(p: Position, level: number, lots: number) {
    const net = direction(p.side) * (cents(level) - cents(p.entry)) - cents(fee);
    return Math.sign(net) * Math.round(Math.abs(net) * cents(lots) / 100) / 100;
  }

  function fill(order: Order) {
    pending = null;
    position = { ...order, initialRisk: round(Math.abs(order.entry - order.sl)), halfTaken: false };
    record("Khớp " + order.kind, order, order.entry);
  }

  function place(side: Side, kind: Kind, requested: number, sl: number, tp: number, lots: number) {
    if (position || pending) throw new Error("Chỉ được có một vị thế hoặc một lệnh chờ.");
    if (!["BUY", "SELL"].includes(side) || !["MARKET", "LIMIT"].includes(kind)) {
      throw new Error("Loại lệnh không hợp lệ.");
    }
    price(requested);
    price(sl);
    price(tp);
    if (!(lots >= 0.01 && lots <= 100 && round(lots) === lots)) {
      throw new Error("Khối lượng từ 0.01 đến 100 lot, bước 0.01.");
    }
    const sign = direction(side);
    const quote = side === "BUY" ? ask() : bid;
    if (Math.abs(cents(requested) - cents(quote)) > cents(maxDeviation)) {
      throw new Error("Giá vào lệch quá 250 USD so với " + (side === "BUY" ? "Ask." : "Bid."));
    }
    if (kind === "LIMIT" && sign * (quote - requested) <= 0) {
      throw new Error("BUY LIMIT phải dưới Ask, SELL LIMIT phải trên Bid.");
    }
    const entry = kind === "MARKET" ? quote : requested;
    const distance = sign * (cents(entry) - cents(sl));
    if (distance <= cents(spread) || sign * (cents(tp) - cents(entry)) <= cents(fee)) {
      throw new Error("Kiểm tra hướng SL/TP. Khoảng SL phải lớn hơn spread, TP phải vượt phí.");
    }
    const risk = estimateRisk(entry, sl, lots);
    if (risk > riskLimit()) throw new Error(`Rủi ro ${risk.toFixed(2)} USD vượt 1% Equity (${riskLimit().toFixed(2)} USD).`);
    const order = { side, kind, entry, sl, tp, lots };
    if (kind === "MARKET") fill(order);
    else {
      pending = order;
      record("Đặt LIMIT", order, entry);
    }
  }

  function cancel() {
    if (!pending) throw new Error("Không có lệnh chờ.");
    record("Hủy LIMIT", pending, pending.entry);
    pending = null;
  }

  function close(p: Position, action: string, level: number, half = false) {
    const lots = half ? p.lots / 2 : p.lots;
    const pnl = profit(p, level, lots);
    realized = round(realized + pnl);
    record(action, { ...p, lots }, level, pnl);
    position = half ? { ...p, lots, halfTaken: true } : null;
  }

  function move(nextBid: number) {
    price(nextBid);
    bid = nextBid;
    // Each move traces a continuous path: fill at the crossed level, including a
    // possible LIMIT and SL in the same step. No gap slippage in this model.
    if (pending && (pending.side === "BUY" ? ask() <= pending.entry : bid >= pending.entry)) fill(pending);
    const p = position;
    if (!p) return;
    const sign = direction(p.side);
    const mark = exitQuote(p.side);
    if (sign * (mark - p.sl) <= 0) close(p, "Chạm SL", p.sl);
    else if (sign * (mark - p.tp) >= 0) close(p, "Chạm TP", p.tp);
  }

  function protection(p: Position) {
    const sign = direction(p.side);
    const mark = exitQuote(p.side);
    const safeSL = round(p.entry + sign * fee);
    const protectedSL = sign * (p.sl - safeSL) >= 0;
    const progress = round(sign * (mark - p.entry));
    const halfBlock = p.halfTaken ? "Đã chốt 50% một lần."
      : cents(p.lots) % 2 !== 0 ? "Không thể chia đôi theo bước 0.01 lot."
      : progress < p.initialRisk ? "Giá chưa đạt +1R."
      : !protectedSL ? "Cần dời SL đủ bù phí."
      : profit(p, mark, p.lots / 2) <= 0 ? "Lãi ròng chưa dương." : "";
    return { safeSL, protectedSL, progress, halfBlock };
  }

  function manage(action: "SL" | "TP" | "HALF" | "CLOSE", level?: number) {
    const p = position;
    if (!p) throw new Error("Không có vị thế mô phỏng.");
    const mark = exitQuote(p.side);
    const sign = direction(p.side);
    const { protectedSL, halfBlock } = protection(p);
    if (action === "CLOSE" || action === "HALF") {
      if (level !== undefined) throw new Error("Đóng theo giá hiện tại, không nhập giá.");
      if (action === "HALF" && halfBlock) throw new Error(halfBlock);
      close(p, action === "HALF" ? "Chốt 50%" : "Đóng vị thế", mark, action === "HALF");
      return;
    }
    price(level);
    if (action === "SL") {
      if (sign * (level - p.sl) <= 0 || sign * (mark - level) <= 0) {
        throw new Error("Chỉ được siết SL, không được chạm hoặc vượt giá thoát hiện tại.");
      }
      p.sl = level;
      record("Dời SL", p, level);
    } else if (action === "TP") {
      if (!protectedSL) throw new Error("Dời SL đủ bù phí trước khi nới TP.");
      if (sign * (level - p.tp) <= 0) throw new Error("TP mới phải xa hơn TP hiện tại.");
      p.tp = level;
      record("Nới TP", p, level);
    } else throw new Error("Thao tác không hợp lệ.");
  }

  function state() {
    const floating = position ? profit(position, exitQuote(position.side), position.lots) : 0;
    return {
      bid, ask: ask(), spread, fee, maxDeviation, realized, floating,
      equity: round(capital + realized + floating), riskLimit: riskLimit(),
      pending: pending && { ...pending }, position: position && { ...position },
      protection: position && protection(position), journal: journal.map(row => ({ ...row })),
    };
  }

  function reset() {
    bid = 90000;
    realized = 0;
    position = pending = null;
    journal.length = 0;
  }
  return { state, place, cancel, move, manage, reset, estimateRisk };
}
