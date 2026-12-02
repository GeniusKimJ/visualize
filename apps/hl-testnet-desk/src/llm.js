// Optional LLM review layer ("verdict"). One or more models (Claude, Grok)
// review each entry candidate produced by the rule-based engine IN PARALLEL and
// vote approve / veto. They never create trades and never touch size or stops.
//
//   LLM_PROVIDERS = auto | claude | grok | claude,grok     (auto = every provider with a key)
//   LLM_COMBINE   = all | any | majority | primary:claude | primary:grok
import Anthropic from '@anthropic-ai/sdk';

const SCHEMA = {
  type: 'object',
  properties: {
    decision: { type: 'string', enum: ['approve', 'veto'] },
    confidence: { type: 'number' },
    reason: { type: 'string' },
  },
  required: ['decision', 'confidence', 'reason'],
  additionalProperties: false,
};

const SYSTEM = `You review entry candidates for an automated perpetual-futures bot that trades on Hyperliquid (paper / testnet).
A rule-based engine already scored six signals (momentum, order flow, funding, open interest, liquidity-sweep proxy, volatility) and proposes one trade with fixed size, stop and take-profit.
Your job: approve or veto. Veto when the signals contradict each other, when the setup chases an extended move, when the stop is likely inside noise, or when evidence is thin. Approve only clear, coherent setups.
Reply with JSON only: {"decision":"approve"|"veto","confidence":0..1,"reason":"..."}.
"reason" must be one short sentence (max 15 words), written like a trading desk log line.`;

function normalize(out) {
  const decision = out?.decision === 'approve' ? 'approve' : 'veto';
  const confidence = Math.max(0, Math.min(1, Number(out?.confidence) || 0));
  return { decision, confidence, reason: String(out?.reason ?? '').slice(0, 160) };
}

export function extractJson(text) {
  try { return JSON.parse(text); } catch { /* fall through */ }
  const m = String(text).match(/\{[\s\S]*\}/);
  if (m) return JSON.parse(m[0]);
  throw new SyntaxError('no JSON object in reply');
}

// ---------------------------------------------------------------- Claude
export class ClaudeReviewer {
  constructor(cfg) {
    this.name = 'claude';
    this.model = cfg.CLAUDE_MODEL;
    this.effort = cfg.LLM_EFFORT;
    this.client = new Anthropic({ apiKey: cfg.ANTHROPIC_API_KEY || undefined, timeout: 60_000, maxRetries: 1 });
  }

  async review(candidate) {
    try {
      const res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 4000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: this.effort, format: { type: 'json_schema', schema: SCHEMA } },
        system: SYSTEM,
        messages: [{ role: 'user', content: 'Candidate:\n' + JSON.stringify(candidate) }],
      });
      if (res.stop_reason === 'refusal') return { decision: 'veto', confidence: 0, reason: 'model declined to review', failed: true, model: res.model };
      const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      return { ...normalize(extractJson(text)), model: res.model };
    } catch (err) {
      let kind = 'error';
      if (err instanceof Anthropic.AuthenticationError) kind = 'auth error';
      else if (err instanceof Anthropic.RateLimitError) kind = 'rate limited';
      else if (err instanceof Anthropic.BadRequestError) kind = 'bad request';
      else if (err instanceof Anthropic.APIConnectionError) kind = 'connection error';
      else if (err instanceof Anthropic.APIError) kind = `API ${err.status}`;
      else if (err instanceof SyntaxError) kind = 'unparseable reply';
      return { error: `${kind}: ${String(err.message).slice(0, 80)}` };
    }
  }
}

// ---------------------------------------------------------------- Grok (xAI, OpenAI-compatible)
export class GrokReviewer {
  constructor(cfg) {
    this.name = 'grok';
    this.model = cfg.XAI_MODEL;
    this.key = cfg.XAI_API_KEY;
    this.base = cfg.XAI_BASE_URL.replace(/\/$/, '');
    this.schemaMode = true; // falls back to plain JSON mode if the schema form is rejected
  }

  async call(body) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 60_000);
    try {
      const res = await fetch(this.base + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.key },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      return { status: res.status, text };
    } finally { clearTimeout(t); }
  }

  async review(candidate) {
    const base = {
      model: this.model,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: 'Candidate:\n' + JSON.stringify(candidate) },
      ],
      max_tokens: 2000,
    };
    try {
      let r = await this.call({
        ...base,
        response_format: this.schemaMode
          ? { type: 'json_schema', json_schema: { name: 'verdict', schema: SCHEMA, strict: true } }
          : { type: 'json_object' },
      });
      if (r.status === 400 && this.schemaMode) {
        this.schemaMode = false;
        r = await this.call({ ...base, response_format: { type: 'json_object' } });
      }
      if (r.status !== 200) {
        const kind = r.status === 401 || r.status === 403 ? 'auth error' : r.status === 429 ? 'rate limited' : `API ${r.status}`;
        return { error: `${kind}: ${r.text.slice(0, 80)}` };
      }
      const data = JSON.parse(r.text);
      const msg = data.choices?.[0]?.message;
      if (msg?.refusal) return { decision: 'veto', confidence: 0, reason: 'model declined to review', failed: true, model: data.model };
      return { ...normalize(extractJson(msg?.content ?? '')), model: data.model || this.model };
    } catch (err) {
      const kind = err.name === 'AbortError' ? 'timeout' : err instanceof SyntaxError ? 'unparseable reply' : 'connection error';
      return { error: `${kind}: ${String(err.message).slice(0, 80)}` };
    }
  }
}

// ---------------------------------------------------------------- panel
export function combineVotes(votes, mode) {
  const ok = votes.filter((v) => v.decision === 'approve');
  if (!votes.length) return { decision: 'approve', rule: 'no reviewers' };
  if (mode.startsWith('primary:')) {
    const name = mode.slice(8);
    const p = votes.find((v) => v.name === name) || votes[0];
    return { decision: p.decision, rule: `primary ${p.name}` };
  }
  if (mode === 'any') return { decision: ok.length > 0 ? 'approve' : 'veto', rule: 'any' };
  if (mode === 'majority') return { decision: ok.length * 2 > votes.length ? 'approve' : 'veto', rule: 'majority' };
  return { decision: ok.length === votes.length ? 'approve' : 'veto', rule: 'all' };
}

export class ReviewPanel {
  constructor(cfg) {
    this.cfg = cfg;
    this.combine = cfg.LLM_COMBINE;
    const want = cfg.LLM_PROVIDERS === 'auto'
      ? ['claude', 'grok']
      : cfg.LLM_PROVIDERS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    this.reviewers = [];
    this.missing = [];
    if (cfg.LLM_ENABLED !== '0') {
      for (const n of want) {
        if (n === 'claude') cfg.ANTHROPIC_API_KEY ? this.reviewers.push(new ClaudeReviewer(cfg)) : this.missing.push('claude (ANTHROPIC_API_KEY)');
        else if (n === 'grok') cfg.XAI_API_KEY ? this.reviewers.push(new GrokReviewer(cfg)) : this.missing.push('grok (XAI_API_KEY)');
      }
    }
    if (cfg.LLM_PROVIDERS === 'auto') this.missing = [];
    this.enabled = this.reviewers.length > 0;
    this.busy = false;
    this.last = null;
    this.stats = {}; // name -> { calls, failed, latencySum, lastVote }
    for (const r of this.reviewers) this.stats[r.name] = { calls: 0, failed: 0, latencySum: 0, last: null };
  }

  get label() { return this.reviewers.map((r) => `${r.name}:${r.model}`).join(' + '); }

  async review(candidate) {
    this.busy = true;
    try {
      const votes = await Promise.all(this.reviewers.map(async (r) => {
        const t0 = Date.now();
        const out = await r.review(candidate);
        const latencyMs = Date.now() - t0;
        let v;
        if (out.error) {
          v = { decision: this.cfg.LLM_FAIL_POLICY === 'approve' ? 'approve' : 'veto', confidence: 0, reason: out.error, failed: true };
        } else v = out;
        v = { ...v, name: r.name, model: v.model || r.model, latencyMs };
        const s = this.stats[r.name];
        s.calls++; s.latencySum += latencyMs; if (v.failed) s.failed++;
        s.last = { ...v, at: Date.now(), coin: candidate.coin, side: candidate.side };
        return v;
      }));
      const c = combineVotes(votes, this.combine);
      const result = { decision: c.decision, rule: c.rule, votes, latencyMs: Math.max(...votes.map((v) => v.latencyMs)) };
      this.last = { ...result, at: Date.now(), coin: candidate.coin };
      return result;
    } finally {
      this.busy = false;
    }
  }
}
