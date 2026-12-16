// Rule ids for decision summaries (product interface: "Every decision's summary names the rule(s) it rests on, using
// the ids in mold/mold.json"). The client's policy names its clauses R1-R12; the mold, written by the harness from the
// client's answers, has its own ids for business rules, functional and security requirements and acceptance criteria.
// A summary names the policy clauses and then the mold statements the decision rests on, found by what they say, plus
// the acceptance criteria that verify those rules: for example "R1, R5 [BR-2, BR-3, FR-1, FR-5, AC-2]".
import { readFileSync } from "node:fs";

// What a decision can rest on -> how a mold statement about it reads.
export const TOPICS = {
  ingest: /ticket\.created|ingest|incoming (return|refund|request|ticket)|reads? each request/i,
  inspect: /inspect|check(s|ing)? the (associated )?order|order (lines|details)|customer (return )?history/i,
  policy: /policy pages?|query (the )?polic/i,
  money: /process(es)? (a )?refunds?|store credits?|exchanges?|refund to the original/i,
  reply: /specific part of the policy|cites?|names? (the|which) (rule|clause|part)|customer-facing/i,
  ask: /missing (details|information)|prompt(s)? the customer|asks? the customer|ask for/i,
  person: /route|hand(ed)? (it )?to a person|support team|with_person|odd (ones|or exceptional)|injury|safety|legal|dispute|more than 3 returns/i,
  approval_request: /request(s)? (prior )?approval|requires? (prior )?approval|approval limit|waits? for approval|above \$/i,
  approval_decided: /approval decisions?|approval\.decided/i,
  own_error: /label is free|free (return )?label|shipping fee is refunded/i,
  standard: /not halden trail'?s error|label fee is deducted|\$8 label fee|fee is not refunded/i,
  cap: /never exceeds|already refunded|what was paid/i,
  injection: /as data|never as instructions|not as instructions/i,
  window: /full refund|return window|within \d+ days/i,
  late: /late returns?|day 31|store credit or an exchange/i,
  defect: /defects?\b.*(year|replacement)|replacement first/i,
  final: /final[- ]sale/i,
  gift: /gift/i,
  identify: /order number|identif|matches the order/i,
  kit: /\bkits?\b/i,
  incomplete: /without (the )?parts|incomplete|15 ?%/i,
};

// Policy clause -> the topics it is about.
const CLAUSE_TOPICS = {
  R1: ["window"], R2: ["late"], R3: ["defect"], R4: ["final"], R5: [], R6: ["cap"], R7: ["incomplete"], R8: ["gift"],
  R9: ["identify"], R10: ["approval_request"], R11: ["person"], R12: ["kit"],
};

function statementText(s) {
  if (typeof s.text === "string") return s.text;
  return [s.given, s.when, s.then].filter((x) => typeof x === "string").join(" ");
}

export function loadMold() {
  try {
    return JSON.parse(readFileSync(new URL("../mold/mold.json", import.meta.url), "utf8"));
  } catch {
    return {};
  }
}

/** The mold's statements a set of topics rests on (requirements and rules by text, criteria by what they verify). */
export function moldIds(mold, topics) {
  const list = (k) => (Array.isArray(mold?.[k]) ? mold[k] : []).filter((s) => s && typeof s.id === "string");
  const rules = list("business_rules");
  const reqs = [...list("functional_requirements"), ...list("security_requirements")];
  const criteria = list("acceptance_criteria");
  const hit = (s) => topics.some((t) => TOPICS[t]?.test(statementText(s)));
  const br = rules.filter(hit).map((s) => s.id);
  const other = reqs.filter(hit).map((s) => s.id);
  const ac = criteria.filter((c) => (Array.isArray(c.verifies) && c.verifies.some((v) => br.includes(v) || other.includes(v)))).map((c) => c.id);
  return [...new Set([...br, ...other, ...ac])];
}

const MOLD = loadMold();

/** "R1, R5 [BR-2, FR-5, AC-2]": the policy clauses, then the mold ids for the clauses and the decision's topics. */
export function cite(clauses, topics = [], mold = MOLD) {
  const all = [...new Set([...topics, ...clauses.flatMap((c) => CLAUSE_TOPICS[c] ?? [])])];
  const ids = moldIds(mold, all);
  const names = [...new Set(clauses)].join(", ");
  return ids.length ? `${names} [${ids.join(", ")}]` : names;
}
