import { LLMProvider, LLMUsage, GenerateTextOptions, GenerateStructuredOutputOptions } from "./interface";
import { estimateCostUsd, recordLlmCall } from "./costLedger";
import { categoryOf } from "./errors";
import { numberFromEnv } from "./openaiCompatible";
import { creativeDomainEffort, isBusinessDomain } from "../../services/creativeDomain";
import { isMalformedJsonError } from "../../business/schemaInstructions";
import { assertPaidCallAllowed, isPaidCallAborted, paidCallPause } from "./paidCallSignal";

/**
 * Wall-clock ceiling on ONE Anthropic HTTP attempt.
 *
 * THIS ADAPTER HAD NO TIMEOUT AT ALL. Every other provider in this repo runs
 * through openaiCompatible.ts, which has carried an AbortController and a
 * 240s default since it was written (ZAI_/NVIDIA_/MOONSHOT_REQUEST_TIMEOUT_MS).
 * Anthropic is the hand-written one, its fetch passed no `signal`, and nothing
 * bounded a request that stopped producing bytes.
 *
 * MEASURED COST OF THAT, production 2026-08-25, episode e579f96e. The
 * script:turn-plan call recorded 912,305 ms of wall time across three attempts
 * — about 304s each — and returned ZERO tokens in and zero out before dying
 * with `fetch failed`. Fifteen minutes bought nothing, on a tier that advertises
 * two to four.
 *
 * The value matches the other providers deliberately rather than being tuned
 * here: it is a stuck-detector, not a latency target, and the successful
 * Anthropic calls in that same episode ran 5-70s, so 240s is far outside normal
 * without being tight enough to cut off slow-but-working work.
 *
 * An abort surfaces as an AbortError, which categorizeNetworkFailure maps to
 * `timeout` — NOT terminal — so the router advances to the next rung instead of
 * stopping. That pairing is the point: bounding the attempt is only useful if
 * the failure it produces is one the chain can act on.
 */
export const ANTHROPIC_TIMEOUT_ENV = "ANTHROPIC_REQUEST_TIMEOUT_MS";
export const ANTHROPIC_DEFAULT_TIMEOUT_MS = 240_000;

export function anthropicRequestTimeoutMs(): number {
  return numberFromEnv(ANTHROPIC_TIMEOUT_ENV, ANTHROPIC_DEFAULT_TIMEOUT_MS);
}

/**
 * THE ONE PLACE an Anthropic model id is declared valid.
 *
 * An id that is not on this list is not merely unusual — it 404s, and it does so
 * at the moment the paid backup rung actually fires, which is the worst possible
 * time to discover a typo. `npm run test:anthropic-model-ids` asserts that the
 * in-code default and every id this repo configures is a member, so an invalid
 * default cannot ship silently. Adding a model means adding it HERE and adding a
 * classification row to the same test.
 *
 * Verified against Anthropic's current model catalog on 2026-08-11. The 5 family
 * (opus/sonnet/fable) and Haiku 4.5 are current; the 4.6/4.8 entries are older
 * generations that remain served and are legal to pin deliberately.
 */
export const ANTHROPIC_MODEL_ALLOWLIST = [
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-fable-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
] as const;

export type AnthropicModelId = (typeof ANTHROPIC_MODEL_ALLOWLIST)[number];

/**
 * The model used when neither a call-site override nor ANTHROPIC_MODEL is set.
 *
 * Opus 5 deliberately: this repository's settled decision is that Opus 5 writes
 * scripts. It is a current, valid id ($5/$25 per MTok) — an audit note claiming
 * otherwise was checked against the catalog on 2026-08-11 and did not hold.
 */
export const ANTHROPIC_DEFAULT_MODEL: AnthropicModelId = "claude-opus-5";

export function isAllowedAnthropicModel(model: string): boolean {
  return (ANTHROPIC_MODEL_ALLOWLIST as readonly string[]).includes(model);
}

/**
 * Opus 4.7+, Opus 5, Sonnet 5, and Fable 5 reject sampling params (400).
 * Matched by substring: "opus-5" cannot collide with "opus-4-5", and the
 * dated legacy ids (opus-4-5-20251101) keep their own separate entries.
 * A model NOT listed here is assumed to be an older one that still accepts
 * temperature — adding a new frontier model means adding it to both lists.
 *
 * Free function rather than a method so the classification can be asserted
 * per-id without constructing a provider (which requires a live credential).
 */
export function anthropicSupportsSampling(model: string): boolean {
  const m = model.toLowerCase();
  return !(
    m.includes("opus-4-7") ||
    m.includes("opus-4-8") ||
    m.includes("opus-5") ||
    m.includes("sonnet-5") ||
    m.includes("fable") ||
    m.includes("mythos")
  );
}

/**
 * Which quality lever buildBody actually pulls for a model.
 *
 * buildBody is an if/else: it sends `temperature` to a sampling-capable model
 * and only reaches the adaptive-thinking branch when sampling is NOT supported.
 * That is fine for every model whose two classifications are mutually exclusive,
 * and silently wrong for one that is BOTH — such a model gets temperature and no
 * thinking, and no thinking headroom either, with nothing anywhere saying so.
 *
 * Extracted as a named function so the branch a model takes is a value that can
 * be asserted, rather than a control-flow detail you have to re-derive by
 * reading two matchers and an if/else. Behaviour is unchanged.
 *
 *   "sampling"          — temperature is sent; thinking is NOT enabled
 *   "adaptive-thinking" — thinking:{type:"adaptive"} + max_tokens headroom
 *   "neither"           — no temperature, no thinking (pre-adaptive, or a model
 *                         that rejects sampling and has no adaptive support)
 */
export type AnthropicTuningMode = "sampling" | "adaptive-thinking" | "neither";

/** Models with native JSON outputs (output_config.format). Not on Opus 4.6/4.7 or Sonnet 4.5/4.6. */
export function anthropicSupportsJsonOutputs(model: string): boolean {
  return /claude-(fable|mythos)-5|claude-(opus|sonnet|haiku)-5|claude-opus-4-(1|5|8)\b|claude-haiku-4-5/.test(model);
}

const UNSUPPORTED_SCHEMA_KEYS = ["minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minItems", "maxItems", "uniqueItems"];

/** The API rejects length/number/array-size constraints and needs
 *  additionalProperties:false on every object. The caller's validator still
 *  enforces the stripped limits after the reply comes back.
 *
 *  The walk follows the SCHEMA's structure. It used to visit every nested
 *  object alike, so a field that happened to be NAMED "maximum" or "minLength"
 *  was deleted from `properties`, and `enum`/`const`/`default` values that were
 *  objects were rewritten. Only real sub-schemas are visited now. */
export function toAnthropicJsonSchema(schema: unknown): any {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const src = schema as Record<string, any>;
  const out: Record<string, any> = {};
  const mapValues = (m: unknown) =>
    m && typeof m === "object" && !Array.isArray(m)
      ? Object.fromEntries(Object.entries(m as Record<string, unknown>).map(([k, v]) => [k, toAnthropicJsonSchema(v)]))
      : m;
  for (const [k, v] of Object.entries(src)) {
    if (UNSUPPORTED_SCHEMA_KEYS.includes(k)) continue;
    if (k === "properties" || k === "$defs" || k === "definitions") out[k] = mapValues(v);
    else if (k === "items") out[k] = Array.isArray(v) ? v.map(toAnthropicJsonSchema) : toAnthropicJsonSchema(v);
    else if (k === "anyOf" || k === "allOf" || k === "oneOf" || k === "prefixItems") out[k] = Array.isArray(v) ? v.map(toAnthropicJsonSchema) : v;
    else out[k] = v; // enum, const, default, description, required, type, format, $ref ...
  }
  const t = out.type;
  if (t === "object" || (Array.isArray(t) && t.includes("object")) || out.properties) out.additionalProperties = false;
  return out;
}

/**
 * Ceiling on HTTP requests ONE generateStructuredOutput call may make.
 *
 * The layers multiply: validator repair (x2) x malformed-JSON retry (x2) x
 * schema-rejected fallback (x2) x network/5xx retries (x3) = up to 24 requests
 * for one call, before the business wrapper's own retry (x2) and the router's
 * next rung. Each layer is reasonable alone; together a bad hour at the
 * provider turned one call into dozens of billed attempts. The healthy path is
 * 1 request, a repair makes it 2, so 6 leaves room for real retries.
 */
export const ANTHROPIC_STRUCTURED_BUDGET_ENV = "ANTHROPIC_STRUCTURED_MAX_REQUESTS";
export function anthropicStructuredRequestBudget(): number {
  return Math.max(1, numberFromEnv(ANTHROPIC_STRUCTURED_BUDGET_ENV, 6));
}

/** Schemas the API has refused as a native format, so the same 400 is not paid
 *  for on every later call. Per process; bounded. */
const REJECTED_NATIVE_SCHEMAS = new Set<string>();

/** Only a 400 that is ABOUT the schema justifies the instruction-only fallback.
 *  "Credit balance too low" and "prompt is too long" are 400s too, and
 *  re-sending those just doubled the failures. */
export function isSchemaRejection(message: string): boolean {
  return /status 400/.test(message) && /schema|output_config|json_schema|\bformat\b|additionalProperties/i.test(message);
}

/** Quoted values can be customer content (a validator echoing what it got).
 *  Logs keep the shape of the complaint, not the values. */
export function redactForLog(message: string, max = 120): string {
  return message.replace(/"[^"]*"|'[^']*'/g, '"…"').slice(0, max);
}

/** What one structured call did. Counts and flags only: never prompt or reply text. */
interface StructuredCallTrace {
  budget: number;
  requests: number;
  mode: "native" | "instruction";
  schemaFallback: boolean;
  jsonRetry: boolean;
  repair: boolean;
  escalatedTokens: boolean;
  stopReason: string | null;
}

export function anthropicTuningMode(model: string): AnthropicTuningMode {
  if (anthropicSupportsSampling(model)) return "sampling";
  if (anthropicSupportsAdaptiveThinking(model)) return "adaptive-thinking";
  return "neither";
}

/**
 * Models the if/else above SHADOWS: both sampling-capable and adaptive-capable,
 * so the adaptive branch is unreachable for them. Empty is the healthy state.
 */
export function anthropicModelsWithShadowedThinking(): string[] {
  return ANTHROPIC_MODEL_ALLOWLIST.filter(
    (m) => anthropicSupportsSampling(m) && anthropicSupportsAdaptiveThinking(m)
  );
}

/** Models where adaptive thinking is supported and worth enabling. */
export function anthropicSupportsAdaptiveThinking(model: string): boolean {
  const m = model.toLowerCase();
  return (
    m.includes("opus-4-6") ||
    m.includes("opus-4-7") ||
    m.includes("opus-4-8") ||
    m.includes("opus-5") ||
    m.includes("sonnet-4-6") ||
    m.includes("sonnet-5") ||
    m.includes("fable") ||
    m.includes("mythos")
  );
}

/**
 * Anthropic Claude provider, hardened for modern models (Opus 5, Opus 4.7/4.8,
 * Sonnet 5, Fable 5):
 *
 * - Model-aware parameters: Opus 4.7+/Opus 5/Sonnet 5/Fable 5 REJECT temperature/
 *   top_p/top_k with a 400 — we only send temperature to models that accept
 *   it. Adaptive thinking is enabled on models that support it (it is NOT on
 *   by default on Opus 4.7/4.8 when the field is omitted).
 * - Response parsing finds the TEXT content block (with thinking enabled,
 *   content[0] can be a thinking block — never assume position 0).
 * - JSON forcing is instruction-based: assistant prefill returns a 400 on
 *   Opus 4.6+ so it must not be used. Parsing tolerates code fences and
 *   leading prose by extracting the outermost JSON object.
 * - Retries 429/500/529 (and network errors) with exponential backoff,
 *   honoring retry-after.
 * - Tracks cumulative token usage for cost reporting.
 */
export class AnthropicLLMProvider implements LLMProvider {
  name = "anthropic";
  private apiKey: string;
  private model: string;
  private usage: LLMUsage = { inputTokens: 0, outputTokens: 0, requestCount: 0 };

  constructor(modelOverride?: string) {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key || key === "your-anthropic-api-key") {
      throw new Error("[Anthropic] Missing or default ANTHROPIC_API_KEY environment variable. Set ANTHROPIC_API_KEY to use Claude for script generation.");
    }
    this.apiKey = key;
    this.model = modelOverride || process.env.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL;
  }

  getAccumulatedUsage(): LLMUsage {
    return { ...this.usage };
  }

  /** See anthropicSupportsSampling — the classification lives at module scope
   *  so it can be asserted per-id without a live credential. */
  private supportsSampling(): boolean {
    return anthropicSupportsSampling(this.model);
  }

  private supportsAdaptiveThinking(): boolean {
    return anthropicSupportsAdaptiveThinking(this.model);
  }

  private buildBody(options: GenerateTextOptions, systemPrompt: string | undefined): Record<string, any> {
    const body: Record<string, any> = {
      model: this.model,
      messages: [{ role: "user", content: options.prompt }],
      max_tokens: options.maxTokens || 8192,
    };
    // System prompt as content blocks with prompt-cache breakpoints. Within
    // one episode the big script system prompt / evidence packet is byte-
    // identical across many calls — the first call writes the cache (1.25x),
    // every later call reads it at 0.1x input price. cache_control on a
    // too-short prefix is a silent no-op, so the marker is always safe.
    const systemBlocks: any[] = [];
    if (systemPrompt) {
      systemBlocks.push({ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } });
    }
    if (options.cacheableContext) {
      systemBlocks.push({ type: "text", text: options.cacheableContext, cache_control: { type: "ephemeral" } });
    }
    if (systemBlocks.length > 0) {
      body.system = systemBlocks;
    }
    // Switch on the NAMED mode rather than re-deriving the if/else here, so the
    // branch this code takes and the branch anthropicTuningMode() reports can
    // never drift apart. Same behaviour as the original if/else.
    const mode = anthropicTuningMode(this.model);
    if (mode === "sampling") {
      if (options.temperature !== undefined) body.temperature = options.temperature;
    } else if (mode === "adaptive-thinking") {
      // Adaptive thinking is the quality lever on these models (sampling
      // params are gone). Not on by default on Opus 4.7/4.8 — set explicitly.
      body.thinking = { type: "adaptive" };
      // Thinking tokens COUNT AGAINST max_tokens. Callers size maxTokens for
      // the visible JSON/text they expect, so without headroom the thinking
      // spend truncates the answer mid-JSON (the v11 outline call died at
      // exactly its 8000 cap and forced the single-shot fallback; the semantic
      // reviewer's intermittent parse failures on v6-v9 were the same
      // mechanism). Headroom only raises the CAP — actual billed output is
      // whatever the model produces.
      const headroom = Number(process.env.LLM_THINKING_HEADROOM_TOKENS) || 8192;
      body.max_tokens = (options.maxTokens || 8192) + headroom;
    }
    // Effort is the cost/quality dial that replaced sampling params on these
    // models (API default is "high"). Left unset unless an operator opts in,
    // so behavior is unchanged until someone deliberately tunes it. Applies
    // only where adaptive thinking does — older models reject output_config.
    // An explicit per-call effort wins; otherwise the operator's LLM_EFFORT.
    // Business research passes one: at the default "high", thinking tokens
    // filled the output cap and the 240s timeout on topic and dossier calls.
    // A business episode's writing calls carry a domain effort (creativeDomain.ts);
    // sports calls have no domain, so this is unchanged for them.
    const effort = (options.effort || creativeDomainEffort() || process.env.LLM_EFFORT || "").trim().toLowerCase();
    if (effort && this.supportsAdaptiveThinking()) {
      body.output_config = { effort };
    }
    return body;
  }

  /**
   * FAILURES ARE RECORDED, not just successes.
   *
   * This adapter used to write to the ledger only inside `if (response.ok)`, so
   * a provider that rejected every single call produced ZERO `[LLMCost]` lines
   * and was invisible to every cost surface. That is not hypothetical: a render
   * on 2026-08-12 made six Anthropic calls, all rejected for insufficient
   * credit, and the ledger showed nothing at all — the run read as "Anthropic
   * was never reached" when Anthropic had been reached and had refused.
   *
   * The same blindness is how a RETIRED model went unnoticed for four days.
   * A dead provider must be loud in the one place people look at cost.
   */
  private async request(body: Record<string, any>, call?: StructuredCallTrace): Promise<any> {
    const startedAt = Date.now();
    const state = { attempts: 0, retries: 0 };
    try {
      return await this.requestWithRetries(body, state, call);
    } catch (err) {
      recordLlmCall({
        provider: this.name,
        model: this.model,
        tkIn: 0,
        tkOut: 0,
        durationMs: Date.now() - startedAt,
        attempts: state.attempts,
        retries: state.retries,
        ok: false,
        failure: categoryOf(err),
        // A failed call bills nothing, and `null` (unpriced) would be a
        // different and wrong claim — this is a measured zero.
        estimatedCostUsd: 0,
      });
      throw err;
    }
  }

  private async requestWithRetries(
    body: Record<string, any>,
    state: { attempts: number; retries: number },
    call?: StructuredCallTrace
  ): Promise<any> {
    const maxRetries = 2;
    let lastErr: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // Every HTTP request (first try, retry, structured repair) stops here
      // once the caller's in-flight lock is lost.
      assertPaidCallAllowed();
      if (call) {
        if (call.requests >= call.budget) {
          // Deliberately not phrased as a JSON error: nothing above may retry it.
          throw new Error(`[Anthropic] structured call stopped after ${call.requests} HTTP requests (budget ${call.budget}). Last error: ${redactForLog(String(lastErr?.message ?? "none"), 200)}`);
        }
        call.requests++;
      }
      state.attempts++;
      if (attempt > 0) state.retries++;
      const startedAt = Date.now();
      // Per ATTEMPT, not per call: a retry gets its own full budget, exactly as
      // openaiCompatible.ts does it. See ANTHROPIC_DEFAULT_TIMEOUT_MS.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), anthropicRequestTimeoutMs());
      try {
        const response = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": this.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (response.ok) {
          const data = await response.json();
          const u = data?.usage;
          if (u) {
            this.usage.inputTokens += u.input_tokens || 0;
            this.usage.outputTokens += u.output_tokens || 0;
            this.usage.requestCount += 1;
            // Measurement only: per-stage cost ledger, provider-reported counts.
            const tkIn = u.input_tokens || 0;
            const tkOut = u.output_tokens || 0;
            const tkCacheRead = u.cache_read_input_tokens || 0;
            const tkCacheWrite = u.cache_creation_input_tokens || 0;
            recordLlmCall({
              provider: this.name,
              model: this.model,
              tkIn,
              tkOut,
              tkCacheRead,
              tkCacheWrite,
              durationMs: Date.now() - startedAt,
              // This provider previously recorded no cost at all, so every
              // Anthropic call logged `cost=unpriced` no matter how the operator
              // configured LLM_PRICE_ANTHROPIC_*. Anthropic is the one PAID rung
              // in the chain, which made the unpriced calls exactly the ones
              // worth pricing. `unpriced: false` is not an assumption — it is
              // what capabilities.ts already declares for this provider.
              //
              // THE MODEL IS PASSED, and on this provider that is load-bearing
              // rather than tidy: Anthropic serves several models at rates that
              // differ by 5x, and the tiering plan runs Opus 5 on the host
              // writers with a cheaper model everywhere else. Priced per
              // provider, every cheap call would be billed at the writers' rate.
              estimatedCostUsd: estimateCostUsd(
                this.name,
                { tkIn, tkOut, tkCacheRead, tkCacheWrite },
                false,
                undefined,
                this.model
              ),
            });
          }
          return data;
        }

        const errorText = await response.text();
        const retryable = response.status === 429 || response.status === 500 || response.status === 529;
        lastErr = new Error(`[Anthropic] API request failed with status ${response.status}: ${errorText}`);
        if (!retryable || attempt === maxRetries) {
          throw lastErr;
        }
        const retryAfter = Number(response.headers.get("retry-after"));
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * Math.pow(4, attempt);
        console.warn(`[Anthropic] ${response.status} — retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt + 1}/${maxRetries}).`);
        await paidCallPause(delayMs);
      } catch (err: any) {
        if (isPaidCallAborted(err)) throw err; // lock lost during back-off: no retry
        if (err === lastErr) throw err; // non-retryable API error re-thrown above
        if (call && call.requests >= call.budget) throw err; // nothing left to retry with
        // Network-level failure — retry unless out of attempts
        lastErr = err;
        if (attempt === maxRetries) throw err;
        // Say so: a timed-out attempt can still be billed, and a silent retry
        // hid a 4-minute timeout (and a doubled bill) in a live business run.
        const timedOut = controller.signal.aborted;
        console.warn(`[Anthropic] ${timedOut ? `request timed out after ${Math.round(anthropicRequestTimeoutMs() / 1000)}s` : `network error (${String(err?.message ?? err).slice(0, 120)})`} — retrying (attempt ${attempt + 1}/${maxRetries}). model=${this.model}`);
        await paidCallPause(2000 * Math.pow(4, attempt));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error("[Anthropic] Request failed.");
  }

  /** With thinking enabled, content[0] may be a thinking block — find the text. */
  private extractText(data: any): string {
    const blocks = Array.isArray(data?.content) ? data.content : [];
    const textBlock = blocks.find((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.length > 0);
    if (!textBlock) {
      if (data?.stop_reason === "refusal") {
        throw new Error("[Anthropic] Request was refused by the model's safety system.");
      }
      throw new Error(`[Anthropic] No text content in response (stop_reason: ${data?.stop_reason}).`);
    }
    return textBlock.text as string;
  }

  async generateText(options: GenerateTextOptions): Promise<string> {
    console.log(`[Anthropic] Requesting messages via model: ${this.model}`);
    const data = await this.request(this.buildBody(options, options.systemPrompt));
    return this.extractText(data);
  }

  async generateStructuredOutput<T = any>(options: GenerateStructuredOutputOptions): Promise<T> {
    const call: StructuredCallTrace = {
      budget: anthropicStructuredRequestBudget(),
      requests: 0,
      mode: "instruction",
      schemaFallback: false,
      jsonRetry: false,
      repair: false,
      escalatedTokens: false,
      stopReason: null,
    };
    const startedAt = Date.now();
    let outcome = "ok";
    try {
      return await this.structuredWithRepair<T>(options, call);
    } catch (err) {
      outcome = `failed:${categoryOf(err)}`;
      throw err;
    } finally {
      // One line per structured call, counts and flags only. This is what makes
      // retry amplification, truncation and schema fallbacks visible in the
      // worker log without printing a prompt or a reply.
      console.log(
        `[Anthropic] structured model=${this.model} outcome=${outcome} mode=${call.mode} requests=${call.requests}/${call.budget}` +
          ` repair=${call.repair} jsonRetry=${call.jsonRetry} schemaFallback=${call.schemaFallback} escalatedTokens=${call.escalatedTokens}` +
          ` stop=${call.stopReason ?? "none"} ms=${Date.now() - startedAt}`
      );
    }
  }

  private async structuredWithRepair<T>(options: GenerateStructuredOutputOptions, call: StructuredCallTrace): Promise<T> {
    // The caller's schema and validator used to be dropped on this provider, so
    // Claude guessed the shape (live: dossier verifiedStatistics came back as an
    // object). Send the schema, run the validator, and on a rejection make ONE
    // repair request naming the error — the contract in interface.ts.
    const withSchema: GenerateStructuredOutputOptions = options.jsonSchema
      ? { ...options, systemPrompt: `${options.systemPrompt || ""}\n\nYour JSON MUST match this JSON Schema exactly (arrays stay arrays, every required key present, respect maxItems/maxLength):\n${JSON.stringify(options.jsonSchema)}` }
      : options;
    const first = await this.structuredWithJsonRetry<T>(withSchema, call);
    const problem = options.validate?.(first) ?? null;
    if (!problem) return first;
    call.repair = true;
    console.warn(`[Anthropic] structured reply failed validation; asking once more (${redactForLog(problem)})`);
    const repaired = await this.structuredWithJsonRetry<T>(
      {
        ...withSchema,
        prompt: `${options.prompt}\n\nYour previous reply was rejected: ${problem}\nReturn the complete JSON again, fixed so it matches the schema.`,
      },
      call
    );
    const still = options.validate?.(repaired) ?? null;
    if (still) throw new Error(`[Anthropic] structured output failed validation after one repair: ${still}`);
    return repaired;
  }

  private async structuredWithJsonRetry<T>(options: GenerateStructuredOutputOptions, call: StructuredCallTrace): Promise<T> {
    try {
      return await this.structuredOnce<T>(options, call);
    } catch (err) {
      // Instruction-only JSON can still come back broken on models without
      // native JSON outputs. Inside a business episode only, such a reply is
      // asked for once more. Sports runs with no creative domain: unchanged.
      if (!isBusinessDomain() || !isMalformedJsonError(err)) throw err;
      call.jsonRetry = true;
      console.warn(`[Anthropic] business structured reply was not valid JSON; asking once more`);
      try {
        return await this.structuredOnce<T>(options, call);
      } catch (again) {
        if (!isMalformedJsonError(again)) throw again;
        // Reworded on purpose: businessLLM() retries anything that reads as a
        // JSON parse failure, and this call has already had its second try.
        throw new Error("[Anthropic] reply was malformed twice in a row; giving up on this call.");
      }
    }
  }

  private async structuredOnce<T = any>(options: GenerateStructuredOutputOptions, call: StructuredCallTrace): Promise<T> {
    // Instruction-based JSON forcing — assistant prefill 400s on Opus 4.6+.
    const systemPromptWithJson = `${options.systemPrompt || ""}\n\nCRITICAL: Respond with a single valid JSON object and nothing else. Start your response with '{' immediately — no markdown code fences, no preamble, no commentary after the closing '}'.`;

    // Native JSON outputs: constrained decoding, so the reply is always valid
    // JSON. Instruction-only forcing let a dialogue line with an unescaped quote
    // kill a business script after both retries (live: host_b_writer "Expected
    // ',' or '}'"). If the API rejects THE SCHEMA, fall back to the old
    // instruction-only request, and remember, so later calls skip the 400.
    const body = this.buildBody(options, systemPromptWithJson);
    const schema = options.jsonSchema && anthropicSupportsJsonOutputs(this.model) ? toAnthropicJsonSchema(options.jsonSchema) : null;
    const schemaKey = schema ? `${this.model}|${JSON.stringify(schema)}` : "";
    const useNative = !!schema && !REJECTED_NATIVE_SCHEMAS.has(schemaKey);
    const send = async (b: Record<string, any>): Promise<any> => {
      if (!useNative) return this.request(b, call);
      try {
        call.mode = "native";
        return await this.request({ ...b, output_config: { ...(b.output_config || {}), format: { type: "json_schema", schema } } }, call);
      } catch (err) {
        if (!isSchemaRejection((err as Error).message)) throw err;
        if (REJECTED_NATIVE_SCHEMAS.size < 200) REJECTED_NATIVE_SCHEMAS.add(schemaKey);
        call.mode = "instruction";
        call.schemaFallback = true;
        console.warn(`[Anthropic] native JSON schema rejected; using instruction-only for this schema from now on (${(err as Error).message.slice(0, 200)})`);
        return this.request(b, call);
      }
    };

    let data = await send(body);
    call.stopReason = data?.stop_reason ?? null;

    // A reply cut off at the cap is not "bad JSON": asking again at the same cap
    // truncates again. Raise the cap ONCE; if that is still not enough, fail
    // with an error that says so and that no JSON-retry layer will repeat.
    if (data?.stop_reason === "max_tokens") {
      const cap = Number(body.max_tokens) || 8192;
      const raised = Math.min(cap * 2, 64000);
      if (raised > cap) {
        call.escalatedTokens = true;
        console.warn(`[Anthropic] structured reply hit max_tokens=${cap}; retrying once at ${raised}. model=${this.model}`);
        data = await send({ ...body, max_tokens: raised });
        call.stopReason = data?.stop_reason ?? null;
      }
      if (data?.stop_reason === "max_tokens") {
        throw new Error(`[Anthropic] structured output was cut off at max_tokens (${Math.max(cap, raised)}); the reply is incomplete. Raise maxTokens for this call or ask for less.`);
      }
    }
    if (data?.stop_reason === "refusal") {
      throw new Error("[Anthropic] Request was refused by the model's safety system.");
    }

    let content = this.extractText(data).trim();

    // Strip markdown code fences if present despite instructions
    if (content.startsWith("```")) {
      const lines = content.split("\n");
      if (lines[0].startsWith("```")) lines.shift();
      if (lines.length && lines[lines.length - 1].startsWith("```")) lines.pop();
      content = lines.join("\n").trim();
    }

    // Reply text is customer content: failures log its size and stop reason only.
    const describe = () => `${content.length} chars, stop_reason=${data?.stop_reason}`;
    try {
      return JSON.parse(content) as T;
    } catch {
      // Last resort: extract the outermost JSON object from surrounding prose.
      const first = content.indexOf("{");
      const last = content.lastIndexOf("}");
      if (first !== -1 && last > first) {
        const body = content.slice(first, last + 1);
        try {
          return JSON.parse(body) as T;
        } catch {
          // fall through: instruction-mode replies sometimes put a raw line break inside a string
        }
        try {
          return JSON.parse(escapeRawControlCharsInStrings(body)) as T;
        } catch (innerErr: any) {
          console.error(`[Anthropic] Failed to parse JSON reply (${describe()})`);
          // The parser's message quotes a snippet of the reply; keep its position only.
          throw new Error(`[Anthropic] Failed to parse output as valid JSON: ${redactForLog(String(innerErr.message), 160)}`);
        }
      }
      console.error(`[Anthropic] Failed to parse JSON reply (${describe()})`);
      throw new Error("[Anthropic] Failed to parse output as valid JSON: no JSON object found in response.");
    }
  }
}

/**
 * Escapes raw control characters (U+0000–U+001F) that appear INSIDE JSON string
 * literals, e.g. an unescaped newline in a long prose field. Characters outside
 * strings (normal whitespace between tokens) are left alone, so valid JSON is unchanged.
 */
export function escapeRawControlCharsInStrings(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      else if (code < 0x20) {
        out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
    } else if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

export default AnthropicLLMProvider;
