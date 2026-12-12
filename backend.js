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
var USAGE_URL = "https://api.nano-gpt.com/api/v1/usage";
var FX_URL = "https://open.er-api.com/v6/latest/USD";
var KEY_NAME = "nanogpt_api_key";
var PRICE_TTL = 6 * 3600000;
var FX_TTL = 30 * 60000;
var ZERO = { requests: 0, cost: 0, input: 0, output: 0, reasoning: 0 };
var priceCache = null;
var fxCache = null;
var pending = new Map;
var baselines = new Map;
var queues = new Map;
var calib = new Map;
var reported = new Map;
var dbg = { events: 0, lastKeys: "", rawKeys: "" };
var userForDbg = null;
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
var utcDay = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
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
        const cr = Number(m?.pricing?.cacheReadInputPer1kTokens) / 1000;
        map.set(String(m.id).toLowerCase(), { prompt: p, completion: c, ...Number.isFinite(cr) && cr >= 0 ? { cacheRead: cr } : {} });
      }
    }
    priceCache = { at: Date.now(), map };
    return map;
  } catch (e) {
    spindle.log?.warn?.("[turn_receipt] price fetch failed: " + e);
    return priceCache?.map ?? null;
  }
}
function matchModel(map, model) {
  if (!map || !model)
    return null;
  const id = model.toLowerCase();
  const noSuffix = id.split(":")[0];
  for (const k of [id, noSuffix]) {
    const v = map.get(k);
    if (v !== undefined)
      return [k, v];
  }
  const tail = noSuffix.split("/").pop();
  for (const [k, v] of map) {
    if (k.split(":")[0].split("/").pop() === tail)
      return [k, v];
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
async function getKey(userId) {
  try {
    return await spindle.enclave.get(KEY_NAME, userId) || null;
  } catch {
    return null;
  }
}
async function fetchUsage(key) {
  const url = `${USAGE_URL}?from=${utcDay(-1)}&to=${utcDay(0)}&group_by=model`;
  const res = await spindle.cors(url, { headers: { Authorization: `Bearer ${key}` } });
  if (res.status === 401 || res.status === 403)
    throw new Error("API \uD0A4\uAC00 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC544\uC694");
  if (res.status !== 200)
    throw new Error("\uC0AC\uC6A9\uB7C9 \uC870\uD68C \uC2E4\uD328 (" + res.status + ")");
  const json = JSON.parse(res.body);
  const map = new Map;
  for (const r of json.byModel ?? []) {
    if (!r?.model)
      continue;
    map.set(String(r.model).toLowerCase(), {
      requests: num(r.requests),
      cost: num(r.netCostUsd ?? r.costUsd),
      input: num(r.inputTokens),
      output: num(r.outputTokens),
      reasoning: num(r.reasoningTokens)
    });
  }
  return map;
}
async function ensureBaseline(userId, model) {
  if (!model)
    return;
  const qk = `${userId}|${model}`;
  if (baselines.has(qk))
    return;
  const key = await getKey(userId);
  if (!key)
    return;
  try {
    const usage = await fetchUsage(key);
    baselines.set(qk, matchModel(usage, model)?.[1] ?? ZERO);
  } catch (e) {
    spindle.log?.warn?.("[turn_receipt] baseline failed: " + e);
  }
}
function settle(userId, model, key, id, est, reply) {
  const qk = `${userId}|${model}`;
  const run = async () => {
    const delays = [4000, 8000, 1e4, 1e4, 1e4, 1e4, 1e4, 1e4, 1e4, 1e4];
    for (const d of delays) {
      await sleep(d);
      let usage;
      try {
        usage = await fetchUsage(key);
      } catch (e) {
        reply({ type: "exact", id, ok: false, source: "api", reason: String(e?.message ?? e) });
        return;
      }
      const cur = matchModel(usage, model)?.[1] ?? ZERO;
      const base = baselines.get(qk);
      if (!base) {
        baselines.set(qk, cur);
        reply({ type: "exact", id, ok: false, source: "api", reason: "\uAE30\uC900\uAC12\uC774 \uC5C6\uC5B4\uC11C \uC774\uBC88 \uD134\uC740 \uAC74\uB108\uB6F0\uC5C8\uC5B4\uC694. \uB2E4\uC74C \uD134\uBD80\uD130 \uC815\uD655\uD574\uC838\uC694." });
        return;
      }
      const dReq = cur.requests - base.requests;
      if (dReq === 1) {
        baselines.set(qk, cur);
        const u = {
          input: cur.input - base.input,
          output: cur.output - base.output,
          reasoning: cur.reasoning - base.reasoning,
          costUsd: Math.max(0, cur.cost - base.cost)
        };
        const prev = calib.get(model) ?? { inp: 1, out: 1 };
        const clamp = (x) => Math.min(2.5, Math.max(0.5, x));
        calib.set(model, {
          inp: est.rawIn && u.input > 0 ? clamp(0.5 * prev.inp + 0.5 * (u.input / est.rawIn)) : prev.inp,
          out: est.rawOut > 0 && u.output > 0 ? clamp(0.5 * prev.out + 0.5 * (u.output / est.rawOut)) : prev.out
        });
        reply({ type: "exact", id, ok: true, source: "api", usage: u });
        return;
      }
      if (dReq > 1 || dReq < 0) {
        baselines.set(qk, cur);
        reply({ type: "exact", id, ok: false, source: "api", reason: "\uAC19\uC740 \uBAA8\uB378\uB85C \uB2E4\uB978 \uC694\uCCAD\uC774 \uAC19\uC774 \uC9D1\uACC4\uB3FC\uC11C \uC774\uBC88 \uD134\uB9CC \uB098\uB20C \uC218 \uC5C6\uC5C8\uC5B4\uC694." });
        return;
      }
    }
    reply({ type: "exact", id, ok: false, source: "api", reason: "\uB098\uB178\uC9C0\uD53C\uD2F0 \uC9D1\uACC4\uC5D0 \uC544\uC9C1 \uBC18\uC601\uB418\uC9C0 \uC54A\uC558\uC5B4\uC694." });
  };
  const prev = queues.get(qk) ?? Promise.resolve();
  queues.set(qk, prev.then(run).catch((e) => spindle.log?.warn?.("[turn_receipt] settle failed: " + e)));
}
function registerBreakdown() {
  let tries = 0;
  const attempt = () => {
    tries++;
    try {
      spindle.on("GENERATION_BREAKDOWN_READY", (payload, uid) => {
        const b = payload?.breakdown;
        if (!payload?.generationId || !b)
          return;
        dbg.events++;
        dbg.lastKeys = Object.keys(b).join(",");
        dbg.rawKeys = b.usage?.provider_raw && typeof b.usage.provider_raw === "object" ? Object.keys(b.usage.provider_raw).join(",") : "";
        if (uid)
          userForDbg = uid;
        reported.set(payload.generationId, {
          usage: b.usage ?? null,
          model: b.model ?? null,
          provider: b.provider ?? null,
          ts: Date.now()
        });
        if (reported.size > 40) {
          const first = reported.keys().next().value;
          if (first !== undefined)
            reported.delete(first);
        }
      });
      return true;
    } catch (e) {
      if (tries < 10)
        setTimeout(attempt, 3000);
      else
        spindle.log?.warn?.("[turn_receipt] breakdown subscribe failed: " + e);
      return false;
    }
  };
  attempt();
}
registerBreakdown();
async function waitReported(generationId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = reported.get(generationId);
    if (r)
      return r;
    await sleep(250);
  }
  return reported.get(generationId) ?? null;
}
function pickNum(...vals) {
  for (const v of vals)
    if (typeof v === "number" && Number.isFinite(v))
      return v;
  return 0;
}
spindle.onFrontendMessage(async (payload, userId, sessionId) => {
  const reply = (msg) => spindle.sendToFrontend(msg, userId, sessionId ? { frontendSessionId: sessionId } : undefined);
  if (payload?.type === "ping") {
    let has = false;
    try {
      has = await spindle.enclave.has(KEY_NAME, userId);
    } catch {}
    reply({ type: "pong", hasKey: has, dbg });
    return;
  }
  if (payload?.type === "set_key") {
    const key = String(payload.key ?? "").trim();
    if (!/^[\x21-\x7e]{8,200}$/.test(key)) {
      reply({ type: "key_status", ok: false, hasKey: false, reason: "\uD0A4 \uD615\uC2DD\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC544\uC694." });
      return;
    }
    try {
      await fetchUsage(key);
      await spindle.enclave.put(KEY_NAME, key, userId);
      baselines.clear();
      reply({ type: "key_status", ok: true, hasKey: true });
    } catch (e) {
      reply({ type: "key_status", ok: false, hasKey: false, reason: String(e?.message ?? e) });
    }
    return;
  }
  if (payload?.type === "clear_key") {
    try {
      await spindle.enclave.delete(KEY_NAME, userId);
    } catch {}
    baselines.clear();
    reply({ type: "key_status", ok: true, hasKey: false });
    return;
  }
  if (payload?.type === "start") {
    pending.set(payload.generationId, measureInput(payload.chatId, payload.model ?? null, userId));
    if (pending.size > 20) {
      const first = pending.keys().next().value;
      if (first !== undefined)
        pending.delete(first);
    }
    ensureBaseline(userId, payload.model ?? null);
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
      const [out, reason, prices, fx, key] = await Promise.all([
        countText(payload.content ?? "", model),
        countText(payload.reasoning ?? "", model),
        loadPrices(),
        loadFx(),
        getKey(userId)
      ]);
      const priceHit = matchModel(prices, model);
      const price = priceHit ? priceHit[1] : null;
      const rawIn = input.inputTokens;
      const rawOut = out.n;
      const c = model ? calib.get(model) : undefined;
      const useCalib = !!c && (input.approximate || out.approx);
      const id = payload.messageId ?? payload.generationId;
      reply({
        type: "receipt",
        receipt: {
          id,
          generationId: payload.generationId,
          messageId: payload.messageId ?? null,
          chatId: payload.chatId,
          stopped: !!payload.stopped,
          model,
          provider: input.provider,
          inputTokens: rawIn == null ? null : Math.round(rawIn * (useCalib ? c.inp : 1)),
          outputTokens: Math.round(rawOut * (useCalib ? c.out : 1)),
          reasoningTokens: reason.n,
          outputChars: [...String(payload.content ?? "")].length,
          outputCharsNoSpace: [...String(payload.content ?? "").replace(/\s+/g, "")].length,
          approximate: input.approximate || out.approx,
          price,
          fx,
          pricesLoaded: !!prices,
          exactState: "pending",
          ts: Date.now()
        }
      });
      const rep = await waitReported(payload.generationId, 15000);
      const u = rep?.usage;
      if (u && (typeof u.prompt_tokens === "number" || typeof u.completion_tokens === "number")) {
        const raw = u.provider_raw && typeof u.provider_raw === "object" ? u.provider_raw : {};
        const cached = pickNum(raw?.prompt_tokens_details?.cached_tokens, raw?.cached_tokens, raw?.prompt_cache_hit_tokens, raw?.input_tokens_details?.cached_tokens, raw?.cache_read_input_tokens);
        const reasoning = pickNum(raw?.completion_tokens_details?.reasoning_tokens, raw?.reasoning_tokens);
        reply({
          type: "exact",
          id,
          ok: true,
          source: "breakdown",
          dbg,
          usage: {
            input: pickNum(u.prompt_tokens),
            output: pickNum(u.completion_tokens),
            reasoning,
            cached,
            model: rep?.model ?? null,
            provider: rep?.provider ?? null
          }
        });
      } else {
        reply({ type: "exact", id, ok: false, source: "breakdown", dbg, reason: "\uB8E8\uBBF8\uBC84\uC2A4\uAC00 \uC774\uBC88 \uC751\uB2F5\uC758 \uC2E4\uC81C \uC0AC\uC6A9\uB7C9\uC744 \uBCF4\uB0B4\uC8FC\uC9C0 \uC54A\uC558\uC5B4\uC694." });
      }
      if (key && model)
        settle(userId, model, key, id, { rawIn, rawOut }, reply);
    } catch (e) {
      spindle.log?.warn?.("[turn_receipt] end failed: " + e);
      reply({ type: "error", message: String(e?.message ?? e) });
    }
  }
});
