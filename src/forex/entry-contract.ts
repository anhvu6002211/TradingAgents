import { z } from "zod";

const price = z.number().positive();
export const proposalIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const trigger = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("IMMEDIATE") }),
  z.strictObject({
    kind: z.enum(["M15_CLOSE_ABOVE", "M15_CLOSE_BELOW"]),
    level: price,
    close_utc: z.iso.datetime(),
  }),
]);
const direction = z.strictObject({
  symbol: z.string(), decision: z.enum(["BUY", "SELL"]),
  proposal_id: proposalIdSchema,
  order_type: z.enum(["MARKET", "LIMIT"]).optional(),
  entry: price, stop_loss: price, take_profit: z.array(price),
  status: z.enum(["WATCHLIST", "CONDITIONAL", "READY_TO_EXECUTE"]),
  trigger: trigger.nullable(),
  // Optional for compatibility with the first P0 contract; READY proposals still have no
  // unresolved conditions after normalization.
  conditions: z.array(z.string().max(240)).max(8).default([]),
}).refine((p) => p.status !== "READY_TO_EXECUTE" || (p.trigger !== null && p.conditions.length === 0));
export const limitMinutes = 60;
export const limitInstructions = `For this Desk, add mandatory order_type (MARKET or LIMIT) to every directional proposal. BUY LIMIT strictly below Ask, SELL LIMIT strictly above Bid. BTCUSDc within 250 USD. LIMIT is an advisory proposal at the original price, not an instruction to trade. A pending LIMIT expires after ${limitMinutes} minutes; a review may cancel it earlier but never extend it. Use IMMEDIATE for LIMIT only if the price touch is the ONLY remaining event. Any other unresolved condition must stay CONDITIONAL. Never turn a LIMIT thesis into MARKET.`;
const hold = z.strictObject({
  symbol: z.string(), decision: z.literal("HOLD"),
  status: z.enum(["WATCHLIST", "CONDITIONAL"]).optional(),
  entry: price.nullish(), stop_loss: price.nullish(), take_profit: z.array(price).nullish(),
});
const decision = z.union([hold, direction]);
export type AiDecision = z.infer<typeof decision>;
export type Proposal = z.infer<typeof direction>;

export const proposalInstructions = [
  'For a directional idea, use exactly these JSON fields: {"symbol":"...","decision":"BUY","proposal_id":"p1","entry":1.2,"stop_loss":1.1,"take_profit":[1.3],"status":"CONDITIONAL","trigger":null,"conditions":["pending confirmation"]}. Use the actual symbol, BUY or SELL, unique alphanumeric proposal_id, and original prices.',
  'WATCHLIST is observation only. CONDITIONAL means any pending, unverified or unsupported condition. Never infer activation from price proximity. Never replace a proposed entry with market price.',
  'READY_TO_EXECUTE requires no outstanding condition: trigger {"kind":"IMMEDIATE"} only for an originally unconditional trade, or {"kind":"M15_CLOSE_ABOVE","level":1.2,"close_utc":"...Z"} (or M15_CLOSE_BELOW) for a sole strict close condition proven by the latest closed M15. Multi-step or unrepresentable triggers must stay CONDITIONAL.',
  'Put any outstanding entry requirements in conditions (array of strings) and use CONDITIONAL. For READY_TO_EXECUTE omit conditions or use an empty array.',
  'For no trade use {"symbol":"...","decision":"HOLD","entry":null,"stop_loss":null,"take_profit":[]}.',
].join(" ");

/** JSON.parse keeps the last duplicate. Scan string tokens first, decoding escapes in
 * keys and keeping a separate key set for each object. JSON.parse checks the grammar. */
export function uniqueJson(text: string): unknown {
  const objects: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    const value = token[0];
    if (value === "{") objects.push(new Set());
    else if (value === "}") objects.pop();
    else {
      let i = token.index + value.length;
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (text[i] !== ":") continue;
      const keys = objects.at(-1);
      const key: string = JSON.parse(value);
      if (!keys || keys.has(key)) return null;
      keys.add(key);
    }
  }
  return JSON.parse(text);
}

const riskVerdict = z.strictObject({
  proposal_id: proposalIdSchema,
  verdict: z.enum(["APPROVED", "REJECTED"]),
});

/** An approval is the entire report, not a suffix that can override a veto. */
export function challengerApproves(report: string, proposalId: string): boolean {
  const line = report.trim();
  const payload = /^RISK_VERDICT[ \t]*:[ \t]*(\{.*\})$/.exec(line)?.[1];
  if (!payload) {
    // Phase 1.5 compact verdict: only the single, unambiguous marker is compatible.
    return /^RISK_APPROVAL[ \t]*:[ \t]*([A-Za-z0-9_-]{1,64})$/.exec(line)?.[1] === proposalId;
  }
  try {
    const result = riskVerdict.safeParse(uniqueJson(payload));
    return result.success && result.data.verdict === "APPROVED" && result.data.proposal_id === proposalId;
  } catch {
    return false;
  }
}

/** Never extract a direction from prose, legacy fields, or an ambiguous report. */
export function readDecision(answer: string, symbol: string, marker: "FINAL_DECISION" | "TRADER_PROPOSAL") {
  const lines = answer.trimEnd().split(/\r?\n/).map((line) => line.trim());
  const candidates = lines.filter((line) => new RegExp(`^(?:\\*\\*)?${marker}[ \\t]*:`).test(line));
  if (candidates.length !== 1 || candidates[0] !== lines.at(-1)) return null;
  const line = candidates[0] ?? "";
  const plain = line.startsWith("**") && line.endsWith("**") ? line.slice(2, -2) : line;
  if (!plain.startsWith(`${marker}:`)) return null;
  try {
    const parsed = decision.safeParse(uniqueJson(plain.slice(marker.length + 1)));
    if (!parsed.success || parsed.data.symbol !== symbol) return null;
    // Free text may carry an additional entry condition in any language. Never guess its meaning.
    if (marker === "FINAL_DECISION" && parsed.data.status === "READY_TO_EXECUTE" && answer.trim() !== line)
      return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function matchesTrader(proposal: Proposal, report: string | undefined) {
  const trader = report && readDecision(report, proposal.symbol, "TRADER_PROPOSAL");
  // Both objects have been normalized to the same strict schema/key order.
  return !!trader && JSON.stringify(trader) === JSON.stringify(proposal);
}

const m15Rows = z.object({ timeframes: z.object({ M15: z.object({
  quality: z.object({ last_closed_close_utc: z.iso.datetime() }),
  columns: z.array(z.string()), rows: z.array(z.array(z.unknown())).min(1),
}) }) });

/** A fresh analysis may confirm a conditional setup. Never promote a waiting plan in-place. */
export function triggerConfirmed(proposal: Proposal, snapshot: unknown) {
  const t = proposal.trigger;
  if (proposal.status !== "READY_TO_EXECUTE" || !t) return false;
  if (t.kind === "IMMEDIATE") return true;
  const parsed = m15Rows.safeParse(snapshot);
  if (!parsed.success) return false;
  const { columns, rows, quality } = parsed.data.timeframes.M15;
  const row = rows.at(-1)!;
  if (columns.slice(0, 5).join(",") !== "time_utc,open,high,low,close" || row.length !== columns.length) return false;
  const [openTime, open, high, low, close] = row;
  const closed = Date.parse(t.close_utc);
  if (!z.iso.datetime().safeParse(openTime).success || closed % 900_000 !== 0 ||
      Date.parse(String(openTime)) + 900_000 !== closed || Date.parse(quality.last_closed_close_utc) !== closed ||
      ![open, high, low, close].every((v) => price.safeParse(v).success)) return false;
  if (Number(high) < Math.max(Number(open), Number(close)) || Number(low) > Math.min(Number(open), Number(close))) return false;
  return t.kind === "M15_CLOSE_ABOVE" ? Number(close) > t.level : Number(close) < t.level;
}
