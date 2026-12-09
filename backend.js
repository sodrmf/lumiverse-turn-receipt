// @bun
// src/estimate.ts
function estimateTokens(text) {
  let t = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c >= 44032 && c <= 55203)
      t += 0.65;
    else if (c >= 12352 && c <= 40959)
      t += 1;
    else if (c < 128) {
      if (ch === " " || ch === `
` || ch === "\t" || ch === "\r")
        t += 0.05;
      else if (/[A-Za-z0-9]/.test(ch))
        t += 0.27;
      else
        t += 0.5;
    } else
      t += 0.6;
  }
  return Math.round(t);
}
function textOfMessage(m) {
  const c = m?.content;
  if (typeof c === "string")
    return c;
  if (Array.isArray(c)) {
    return c.map((p) => typeof p === "string" ? p : p?.text ?? "").join(`
`);
  }
  return "";
}

// src/backend.ts
var MODELS_URL = "https://nano-gpt.com/api/v1/models?detailed=true";
var FX_URL = "https://open.er-api.com/v6/latest/USD";
var PRICE_TTL = 6 * 3600000;
var FX_TTL = 30 * 60000;
var priceCache = null;
var fxCache = null;
var pending = new Map;
async function loadPrices() {
  if (priceCache && Date.now() - priceCache.at < PRICE_TTL)
    return priceCache.map;
  try {
    const res = await spindle.cors(MODELS_URL);
    if (res.status !== 200)
      throw new Error("status " + res.status);
    const json = JSON.parse(res.body);
    const map = new Map;
    for (const m of json.data ?? []) {
      if (m?.available === false)
        continue;
      const p = Number(m?.pricing?.prompt) / 1e6;
      const c = Number(m?.pricing?.completion) / 1e6;
      if (m?.id && Number.isFinite(p) && Number.isFinite(c) && p >= 0 && c >= 0) {
        map.set(String(m.id).toLowerCase(), { prompt: p, completion: c });
      }
    }
    priceCache = { at: Date.now(), map };
    return map;
  } catch (e) {
    spindle.log?.warn?.("[turn_receipt] price fetch failed: " + e);
    return priceCache?.map ?? null;
  }
}
function findPrice(map, model) {
  if (!map || !model)
    return null;
  const id = model.toLowerCase();
  const noSuffix = id.split(":")[0];
  const direct = map.get(id) ?? map.get(noSuffix);
  if (direct)
    return direct;
  const tail = noSuffix.split("/").pop();
  for (const [k, v] of map) {
    if (k.split(":")[0].split("/").pop() === tail)
      return v;
  }
  return null;
}
async function loadFx() {
  if (fxCache && Date.now() - fxCache.at < FX_TTL)
    return fxCache;
  try {
    const res = await spindle.cors(FX_URL);
    if (res.status !== 200)
      throw new Error("status " + res.status);
    const json = JSON.parse(res.body);
    const rate = Number(json?.rates?.KRW);
    if (!Number.isFinite(rate) || rate <= 0)
      throw new Error("no KRW");
    fxCache = { at: Date.now(), rate, updated: json.time_last_update_utc ?? null };
    return fxCache;
  } catch (e) {
    spindle.log?.warn?.("[turn_receipt] fx fetch failed: " + e);
    return fxCache ? { rate: fxCache.rate, updated: fxCache.updated } : null;
  }
}
async function countText(text, model) {
  if (!text)
    return { n: 0, approx: false };
  try {
    const r = await spindle.tokens.countText(text, model ? { model } : undefined);
    if (!r.approximate)
      return { n: r.total_tokens, approx: false };
  } catch {
    if (model) {
      try {
        const r = await spindle.tokens.countText(text);
        if (!r.approximate)
          return { n: r.total_tokens, approx: false };
      } catch {}
    }
  }
  return { n: estimateTokens(text), approx: true };
}
async function measureInput(chatId, model, userId) {
  try {
    const r = await spindle.generate.dryRun({ chatId }, userId);
    const msgs = r?.messages ?? [];
    const usedModel = model ?? r?.model ?? null;
    let n = null;
    let approx = true;
    try {
      const c = await spindle.tokens.countMessages(msgs, usedModel ? { model: usedModel } : undefined);
      if (!c.approximate) {
        n = c.total_tokens;
        approx = false;
      }
    } catch {}
    if (n === null)
      n = estimateTokens(msgs.map(textOfMessage).join(`
`));
    return { inputTokens: n, model: usedModel, provider: r?.provider ?? null, approximate: approx };
  } catch (e) {
    spindle.log?.warn?.("[turn_receipt] dryRun failed: " + e);
    return { inputTokens: null, model, provider: null, approximate: true };
  }
}
spindle.onFrontendMessage(async (payload, userId, sessionId) => {
  const reply = (msg) => spindle.sendToFrontend(msg, userId, sessionId ? { frontendSessionId: sessionId } : undefined);
  if (payload?.type === "ping") {
    reply({ type: "pong" });
    return;
  }
  if (payload?.type === "start") {
    pending.set(payload.generationId, measureInput(payload.chatId, payload.model ?? null, userId));
    if (pending.size > 20) {
      const first = pending.keys().next().value;
      if (first !== undefined)
        pending.delete(first);
    }
    return;
  }
  if (payload?.type === "end") {
    try {
      const input = await pending.get(payload.generationId) ?? {
        inputTokens: null,
        model: payload.model ?? null,
        provider: null,
        approximate: true
      };
      pending.delete(payload.generationId);
      const model = payload.model ?? input.model;
      const [out, reason, prices, fx] = await Promise.all([
        countText(payload.content ?? "", model),
        countText(payload.reasoning ?? "", model),
        loadPrices(),
        loadFx()
      ]);
      const price = findPrice(prices, model);
      reply({
        type: "receipt",
        receipt: {
          id: payload.messageId ?? payload.generationId,
          generationId: payload.generationId,
          messageId: payload.messageId ?? null,
          chatId: payload.chatId,
          stopped: !!payload.stopped,
          model,
          provider: input.provider,
          inputTokens: input.inputTokens,
          outputTokens: out.n,
          reasoningTokens: reason.n,
          approximate: input.approximate || out.approx,
          price,
          fx,
          pricesLoaded: !!prices,
          ts: Date.now()
        }
      });
    } catch (e) {
      spindle.log?.warn?.("[turn_receipt] end failed: " + e);
      reply({ type: "error", message: String(e?.message ?? e) });
    }
  }
});
