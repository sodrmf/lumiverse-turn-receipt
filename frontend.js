// src/frontend.ts
var LS_R = "lvr_receipts_v1";
var LS_S = "lvr_settings_v1";
var MAX_RECEIPTS = 300;
var DEFAULT_SETTINGS = { discount: 0, manualIn: null, manualOut: null };
function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw)
      return JSON.parse(raw);
  } catch {}
  return fallback;
}
function writeJson(key, v) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {}
}
var fmt = (n) => Math.round(n).toLocaleString("ko-KR");
function cost(r, s) {
  const pin = s.manualIn != null ? s.manualIn / 1e6 : r.price?.prompt;
  const pout = s.manualOut != null ? s.manualOut / 1e6 : r.price?.completion;
  if (pin == null || pout == null)
    return { usd: null, krw: null };
  const raw = (r.inputTokens ?? 0) * pin + (r.outputTokens + r.reasoningTokens) * pout;
  const usd = raw * (1 - s.discount / 100);
  return { usd, krw: r.fx ? usd * r.fx.rate : null };
}
function krwText(krw) {
  if (krw == null)
    return "—";
  if (krw < 1)
    return "1원 미만";
  return `약 ${fmt(krw)}원`;
}
var CSS = `
.lvr-wrap{display:flex;flex-direction:column;gap:11px;padding:2px 2px 8px;font-size:14.5px;color:var(--lumiverse-text,inherit)}
.lvr-top{display:flex;align-items:center;gap:8px;justify-content:flex-end;min-height:26px}
.lvr-badge{padding:3px 11px;border-radius:999px;font-size:12.5px;font-weight:600;color:#c4b5fd;border:1.5px solid #7c5cd6;background:rgba(124,92,214,.18)}
.lvr-gear{border:0;background:transparent;color:inherit;opacity:.6;font-size:18px;cursor:pointer;padding:2px 6px}
.lvr-row{display:flex;justify-content:space-between;align-items:baseline;gap:14px}
.lvr-k{opacity:.62}
.lvr-v{font-weight:650;text-align:right;word-break:break-all}
.lvr-hr{height:1px;background:color-mix(in srgb,currentColor 14%,transparent);margin:3px 0}
.lvr-usd{color:#a78bfa;font-weight:750;font-size:17px}
.lvr-krw{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:15px 17px;border-radius:15px;background:color-mix(in srgb,currentColor 8%,transparent)}
.lvr-krw b{font-size:23px}
.lvr-foot{font-size:11.5px;opacity:.55;text-align:right;line-height:1.55}
.lvr-empty{padding:18px 4px;opacity:.7;text-align:center}
.lvr-chip{display:inline-flex;align-items:center;gap:5px;margin:8px 0 2px;padding:3px 10px;border-radius:999px;font-size:11.5px;
  border:1px solid color-mix(in srgb,currentColor 20%,transparent);background:color-mix(in srgb,currentColor 6%,transparent);
  color:inherit;opacity:.75;cursor:pointer}
.lvr-set{display:flex;flex-direction:column;gap:10px}
.lvr-field{display:flex;justify-content:space-between;align-items:center;gap:12px}
.lvr-field input{width:110px;padding:7px 9px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 22%,transparent);
  background:color-mix(in srgb,currentColor 6%,transparent);color:inherit;font:inherit;text-align:right}
.lvr-hint{font-size:12px;opacity:.6;line-height:1.5}
`;
function setup(ctx) {
  let settings = { ...DEFAULT_SETTINGS, ...readJson(LS_S, {}) };
  let receipts = readJson(LS_R, {});
  const disposers = [];
  disposers.push(ctx.dom.addStyle(CSS));
  const diag = { started: 0, ended: 0, stopped: 0, receipts: 0, backend: false, chips: 0, errors: [] };
  const note = (e) => {
    diag.errors.push(String(e?.message ?? e));
    if (diag.errors.length > 4)
      diag.errors.shift();
  };
  function safeOn(name, cb) {
    try {
      disposers.push(ctx.events.on(name, cb));
    } catch (e) {
      note(`${name} 구독 실패: ${e?.message ?? e}`);
    }
  }
  const runs = new Map;
  safeOn("GENERATION_STARTED", (p) => {
    diag.started++;
    if (!p?.generationId)
      return;
    runs.set(p.generationId, {
      chatId: p.chatId,
      model: p.model ?? null,
      target: p.targetMessageId ?? null,
      reasoning: ""
    });
    try {
      ctx.sendToBackend({ type: "start", generationId: p.generationId, chatId: p.chatId, model: p.model ?? null });
    } catch (e) {
      note(e);
    }
  });
  safeOn("STREAM_TOKEN_RECEIVED", (p) => {
    if (p?.type !== "reasoning")
      return;
    const run = runs.get(p.generationId);
    if (run && typeof p.token === "string")
      run.reasoning += p.token;
  });
  function finish(p, stopped) {
    const run = runs.get(p?.generationId);
    if (!run || p?.error) {
      runs.delete(p?.generationId);
      return;
    }
    runs.delete(p.generationId);
    if (stopped)
      diag.stopped++;
    else
      diag.ended++;
    try {
      ctx.sendToBackend({
        type: "end",
        generationId: p.generationId,
        chatId: p.chatId ?? run.chatId,
        messageId: p.messageId ?? run.target ?? null,
        model: run.model,
        content: p.content ?? "",
        reasoning: run.reasoning,
        stopped
      });
    } catch (e) {
      note(e);
    }
  }
  safeOn("GENERATION_ENDED", (p) => finish(p, false));
  safeOn("GENERATION_STOPPED", (p) => finish(p, true));
  try {
    disposers.push(ctx.onBackendMessage((msg) => {
      if (msg?.type === "pong") {
        diag.backend = true;
        return;
      }
      if (msg?.type === "error") {
        note("백엔드: " + msg.message);
        return;
      }
      if (msg?.type !== "receipt")
        return;
      diag.receipts++;
      const r = msg.receipt;
      receipts[r.id] = r;
      const keys = Object.keys(receipts);
      if (keys.length > MAX_RECEIPTS) {
        keys.sort((a, b) => receipts[a].ts - receipts[b].ts);
        for (const k of keys.slice(0, keys.length - MAX_RECEIPTS))
          delete receipts[k];
      }
      writeJson(LS_R, receipts);
      syncChips();
    }));
    ctx.sendToBackend({ type: "ping" });
  } catch (e) {
    note("백엔드 연결 실패: " + (e?.message ?? e));
  }
  let modal = null;
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls)
      e.className = cls;
    if (text != null)
      e.textContent = text;
    return e;
  }
  function row(k, v, vcls) {
    const r = el("div", "lvr-row");
    r.append(el("span", "lvr-k", k), el("span", "lvr-v" + (vcls ? " " + vcls : ""), v));
    return r;
  }
  function diagBox() {
    const d = el("div", "lvr-hint");
    const lines = [
      `진단 · 백엔드 ${diag.backend ? "연결됨" : "응답 없음"} · 생성 시작 ${diag.started} / 종료 ${diag.ended + diag.stopped} · 영수증 ${diag.receipts} · 칩 ${diag.chips}`,
      ...diag.errors.map((e) => "⚠ " + e)
    ];
    d.textContent = lines.join(`
`);
    d.style.whiteSpace = "pre-wrap";
    return d;
  }
  function openReceipt(r) {
    try {
      modal?.dismiss();
    } catch {}
    modal = ctx.ui.showModal({ title: "청구 내역", width: 380 });
    let showSettings = false;
    const draw = () => {
      const root = modal.root;
      root.replaceChildren();
      const wrap = el("div", "lvr-wrap");
      const top = el("div", "lvr-top");
      if (settings.discount > 0)
        top.appendChild(el("span", "lvr-badge", `${settings.discount}% 할인`));
      const gear = el("button", "lvr-gear", showSettings ? "✕" : "⚙");
      gear.setAttribute("aria-label", "설정");
      gear.addEventListener("click", () => {
        showSettings = !showSettings;
        draw();
      });
      top.appendChild(gear);
      wrap.appendChild(top);
      if (showSettings) {
        const set = el("div", "lvr-set");
        const field = (label, value, onSet, ph) => {
          const f = el("label", "lvr-field");
          f.appendChild(el("span", "", label));
          const input = document.createElement("input");
          input.type = "number";
          input.inputMode = "decimal";
          input.step = "any";
          input.min = "0";
          input.placeholder = ph;
          input.value = value == null ? "" : String(value);
          input.addEventListener("change", () => {
            const n = input.value.trim() === "" ? null : Number(input.value);
            onSet(n != null && Number.isFinite(n) && n >= 0 ? n : null);
            writeJson(LS_S, settings);
            syncChips();
          });
          f.appendChild(input);
          set.appendChild(f);
        };
        field("할인율 (%)", settings.discount, (v) => {
          settings = { ...settings, discount: Math.min(100, v ?? 0) };
        }, "0");
        field("입력 단가 ($/100만)", settings.manualIn, (v) => {
          settings = { ...settings, manualIn: v };
        }, "자동");
        field("출력 단가 ($/100만)", settings.manualOut, (v) => {
          settings = { ...settings, manualOut: v };
        }, "자동");
        set.appendChild(diagBox());
        set.appendChild(el("div", "lvr-hint", "단가를 비워 두면 나노지피티 모델 목록의 단가를 자동으로 씁니다. 목록에 없는 모델이면 직접 넣어 주세요. 값을 바꾸면 이미 쌓인 영수증에도 적용돼요."));
        wrap.appendChild(set);
        root.appendChild(wrap);
        return;
      }
      if (!r) {
        wrap.appendChild(el("div", "lvr-empty", "아직 기록된 영수증이 없어요. 응답을 한 번 받아 보세요."));
        wrap.appendChild(diagBox());
        root.appendChild(wrap);
        return;
      }
      const c = cost(r, settings);
      wrap.appendChild(row("모델", r.model ?? "알 수 없음"));
      wrap.appendChild(row("입력 토큰", r.inputTokens == null ? "—" : `${fmt(r.inputTokens)} 토큰`));
      wrap.appendChild(row("출력 토큰", `${fmt(r.outputTokens)} 토큰`));
      if (r.reasoningTokens > 0)
        wrap.appendChild(row("추론 토큰", `${fmt(r.reasoningTokens)} 토큰`));
      wrap.appendChild(el("div", "lvr-hr"));
      wrap.appendChild(row("달러 (USD)", c.usd == null ? "단가 없음" : `$${c.usd.toFixed(5)}`, "lvr-usd"));
      const krw = el("div", "lvr-krw");
      krw.append(el("span", "lvr-v", "원화 환산"), el("b", "", krwText(c.krw)));
      wrap.appendChild(krw);
      const foot = [];
      if (c.usd == null)
        foot.push(r.pricesLoaded ? "이 모델의 단가를 찾지 못했어요. ⚙에서 직접 입력할 수 있어요." : "단가 목록을 불러오지 못했어요.");
      else
        foot.push(`나노지피티 단가${settings.discount > 0 ? ` · ${settings.discount}% 할인 적용` : ""}`);
      foot.push(r.fx ? `실시간 환율 1$ = ${r.fx.rate.toLocaleString("ko-KR", { maximumFractionDigits: 1 })}원` : "환율을 불러오지 못했어요.");
      foot.push(r.approximate ? "토큰 수는 추정치예요 (프롬프트를 다시 조립해 센 값)." : "토큰 수는 프롬프트를 다시 조립해 센 값이라 실제 청구와 조금 다를 수 있어요.");
      if (r.stopped)
        foot.push("중간에 멈춘 응답이에요.");
      const f = el("div", "lvr-foot");
      f.innerHTML = foot.map((t) => t.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch])).join("<br>");
      wrap.appendChild(f);
      root.appendChild(wrap);
    };
    draw();
  }
  function latest() {
    let best = null;
    for (const r of Object.values(receipts))
      if (!best || r.ts > best.ts)
        best = r;
    return best;
  }
  const wrappers = new Map;
  function chipHtml(r) {
    const c = cost(r, settings);
    const text = c.krw != null ? krwText(c.krw) : `${fmt(r.outputTokens)}토큰`;
    const safe = text.replace(/[&<>"]/g, "");
    return `<button type="button" class="lvr-chip" data-lvr-mid="${String(r.id).replace(/[^\w-]/g, "")}">\uD83E\uDDFE ${safe}</button>`;
  }
  function syncChips() {
    let els = [];
    try {
      els = ctx.dom.listMessageElements();
    } catch {
      return;
    }
    for (const { messageId, element } of els) {
      const r = receipts[messageId];
      if (!r)
        continue;
      const sel = `[data-lvr-mid="${String(r.id).replace(/[^\w-]/g, "")}"]`;
      const existing = element.querySelector(sel);
      if (existing) {
        const t = "\uD83E\uDDFE " + (cost(r, settings).krw != null ? krwText(cost(r, settings).krw) : `${fmt(r.outputTokens)}토큰`);
        if (existing.textContent !== t)
          existing.textContent = t;
        continue;
      }
      const old = wrappers.get(messageId);
      if (old) {
        try {
          ctx.dom.uninject(old);
        } catch {}
      }
      try {
        wrappers.set(messageId, ctx.dom.inject(element, chipHtml(r)));
        diag.chips++;
      } catch (e) {
        note("칩 삽입 실패: " + (e?.message ?? e));
      }
    }
  }
  const timer = window.setInterval(syncChips, 2000);
  disposers.push(() => window.clearInterval(timer));
  setTimeout(syncChips, 600);
  const onClick = (e) => {
    const t = e.target?.closest?.("[data-lvr-mid]");
    if (!t)
      return;
    const id = t.getAttribute("data-lvr-mid");
    const r = Object.values(receipts).find((x) => String(x.id).replace(/[^\w-]/g, "") === id) ?? null;
    openReceipt(r);
  };
  document.addEventListener("click", onClick);
  disposers.push(() => document.removeEventListener("click", onClick));
  try {
    const action = ctx.ui.registerInputBarAction({ id: "lvr_last", label: "마지막 영수증" });
    action.onClick(() => openReceipt(latest()));
    disposers.push(() => action.destroy());
  } catch (e) {
    console.warn("[turn_receipt] input bar action failed", e);
  }
  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d();
      } catch {}
    }
    try {
      modal?.dismiss();
    } catch {}
    for (const w of wrappers.values()) {
      try {
        ctx.dom.uninject(w);
      } catch {}
    }
    try {
      ctx.dom.cleanup();
    } catch {}
  };
}
export {
  setup
};
