// Optional LLM review layer ("verdict"): a Claude model approves or vetoes
// an entry candidate produced by the rule-based engine. It never creates trades
// by itself and never touches sizing/stops. Disabled unless ANTHROPIC_API_KEY is set.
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

const SYSTEM = `You review entry candidates for an automated perpetual-futures bot that trades on the Hyperliquid TESTNET (no real money).
A rule-based engine already scored six signals (momentum, order flow, funding, open interest, liquidity-sweep proxy, volatility) and proposes one trade with fixed size, stop and take-profit.
Your job: approve or veto. Veto when the signals contradict each other, when the setup chases an extended move, when the stop is likely inside noise, or when evidence is thin. Approve only clear, coherent setups.
"reason" must be one short sentence (max 15 words), written like a trading desk log line.`;

export class LlmReviewer {
  constructor(cfg) {
    this.cfg = cfg;
    const want = cfg.LLM_ENABLED;
    this.enabled = want === '1' || (want === 'auto' && !!cfg.ANTHROPIC_API_KEY);
    this.model = cfg.LLM_MODEL;
    this.client = this.enabled ? new Anthropic({ apiKey: cfg.ANTHROPIC_API_KEY || undefined, timeout: 60_000, maxRetries: 1 }) : null;
    this.busy = false;
    this.last = null;
    this.calls = 0;
  }

  async review(candidate) {
    if (!this.enabled) return { decision: 'approve', reason: 'LLM review disabled', skipped: true };
    this.busy = true;
    this.calls++;
    const started = Date.now();
    try {
      const res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 4000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: {
          effort: this.cfg.LLM_EFFORT,
          format: { type: 'json_schema', schema: SCHEMA },
        },
        system: SYSTEM,
        messages: [{ role: 'user', content: 'Candidate:\n' + JSON.stringify(candidate) }],
      });
      if (res.stop_reason === 'refusal') {
        return this.finish({ decision: 'veto', confidence: 0, reason: 'model declined to review', model: res.model }, started);
      }
      const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const out = JSON.parse(text);
      return this.finish({ ...out, model: res.model }, started);
    } catch (err) {
      let kind = 'error';
      if (err instanceof Anthropic.AuthenticationError) kind = 'auth error';
      else if (err instanceof Anthropic.RateLimitError) kind = 'rate limited';
      else if (err instanceof Anthropic.BadRequestError) kind = 'bad request';
      else if (err instanceof Anthropic.APIConnectionError) kind = 'connection error';
      else if (err instanceof Anthropic.APIError) kind = `API ${err.status}`;
      else if (err instanceof SyntaxError) kind = 'unparseable reply';
      const decision = this.cfg.LLM_FAIL_POLICY === 'approve' ? 'approve' : 'veto';
      return this.finish({ decision, confidence: 0, reason: `LLM ${kind}: ${String(err.message).slice(0, 80)}`, failed: true }, started);
    } finally {
      this.busy = false;
    }
  }

  finish(out, started) {
    out.latencyMs = Date.now() - started;
    this.last = { ...out, at: Date.now() };
    return out;
  }
}
