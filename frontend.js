// src/frontend.ts
var LS_R = "lvr_receipts_v2";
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
  const ex = r.exact;
  if (ex?.billed && typeof ex.costUsd === "number") {
    return { usd: ex.costUsd, krw: r.fx ? ex.costUsd * r.fx.rate : null, exact: true };
  }
  const pin = s.manualIn != null ? s.manualIn / 1e6 : r.price?.prompt;
  const pout = s.manualOut != null ? s.manualOut / 1e6 : r.price?.completion;
  if (pin == null || pout == null)
    return { usd: null, krw: null, exact: !!ex };
  const inTok = ex ? ex.input : r.inputTokens ?? 0;
  const outTok = ex ? ex.output : r.outputTokens + r.reasoningTokens;
  const cached = Math.min(ex?.cached ?? 0, inTok);
  const pcache = s.manualIn != null ? pin : r.price?.cacheRead ?? pin;
  const raw = (inTok - cached) * pin + cached * pcache + outTok * pout;
  const usd = raw * (1 - s.discount / 100);
  return { usd, krw: r.fx ? usd * r.fx.rate : null, exact: !!ex };
}
function krwText(krw) {
  if (krw == null)
    return "—";
  if (krw < 1)
    return "1원 미만";
  return `약 ${fmt(krw)}원`;
}
function chipText(r, s) {
  const c = cost(r, s);
  const body = c.krw != null ? krwText(c.krw) : `${fmt(r.outputTokens)}토큰`;
  return `\uD83E\uDDFE ${c.exact ? "" : "≈ "}${body}`;
}
var CSS = `
.lvr-wrap{display:flex;flex-direction:column;gap:11px;padding:2px 2px 8px;font-size:14.5px;color:var(--lumiverse-text,inherit)}
.lvr-top{display:flex;align-items:center;gap:8px;justify-content:flex-end;min-height:26px}
.lvr-badge{padding:3px 11px;border-radius:999px;font-size:12.5px;font-weight:600;color:#7c5cd6;border:1.5px solid #7c5cd6;background:rgba(124,92,214,.12)}
.lvr-badge.ok{color:#2f9e63;border-color:#2f9e63;background:rgba(47,158,99,.12)}
.lvr-gear{border:0;background:transparent;color:inherit;opacity:.6;font-size:18px;cursor:pointer;padding:2px 6px}
.lvr-row{display:flex;justify-content:space-between;align-items:baseline;gap:14px}
.lvr-k{opacity:.62;white-space:nowrap}
.lvr-v{font-weight:650;text-align:right;word-break:break-all}
.lvr-hr{height:1px;background:color-mix(in srgb,currentColor 14%,transparent);margin:3px 0}
.lvr-usd{color:#8b6cf0;font-weight:750;font-size:17px}
.lvr-krw{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:15px 17px;border-radius:15px;background:color-mix(in srgb,currentColor 8%,transparent)}
.lvr-krw b{font-size:23px}
.lvr-foot{font-size:11.5px;opacity:.6;text-align:right;line-height:1.55}
.lvr-empty{padding:18px 4px;opacity:.7;text-align:center}
.lvr-set{display:flex;flex-direction:column;gap:10px}
.lvr-field{display:flex;justify-content:space-between;align-items:center;gap:12px}
.lvr-field input{width:120px;padding:7px 9px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 22%,transparent);
  background:color-mix(in srgb,currentColor 6%,transparent);color:inherit;font:inherit;text-align:right}
.lvr-keyrow{display:flex;gap:8px}
.lvr-keyrow input{flex:1;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 22%,transparent);
  background:color-mix(in srgb,currentColor 6%,transparent);color:inherit;font:inherit}
.lvr-btn{padding:8px 13px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 25%,transparent);
  background:color-mix(in srgb,currentColor 8%,transparent);color:inherit;font:inherit;font-weight:600;cursor:pointer}
.lvr-hint{font-size:12px;opacity:.65;line-height:1.5;white-space:pre-wrap}
.lvr-act{display:inline-flex;align-items:center;justify-content:center;flex:none;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;opacity:.72;cursor:pointer;-webkit-tap-highlight-color:transparent}
.lvr-act:hover{opacity:1}
.lvr-act svg{width:13px;height:13px;display:block}
`;
function setup(ctx) {
  let settings = { ...DEFAULT_SETTINGS, ...readJson(LS_S, {}) };
  const receipts = readJson(LS_R, {});
  let hasKey = false;
  let keyMsg = "";
  const disposers = [];
  disposers.push(ctx.dom.addStyle(CSS));
  const diag = { started: 0, ended: 0, stopped: 0, receipts: 0, backend: false, chips: 0, errors: [], dbg: null };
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
  let redraw = null;
  const persist = () => {
    const keys = Object.keys(receipts);
    if (keys.length > MAX_RECEIPTS) {
      keys.sort((a, b) => receipts[a].ts - receipts[b].ts);
      for (const k of keys.slice(0, keys.length - MAX_RECEIPTS))
        delete receipts[k];
    }
    writeJson(LS_R, receipts);
  };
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
      switch (msg?.type) {
        case "pong":
          diag.backend = true;
          diag.dbg = msg.dbg ?? null;
          hasKey = !!msg.hasKey;
          return;
        case "error":
          note("백엔드: " + msg.message);
          return;
        case "key_status":
          hasKey = !!msg.hasKey;
          keyMsg = msg.ok ? msg.hasKey ? "키를 저장했어요. 다음 응답부터 실제 청구액이 나와요." : "키를 삭제했어요." : `저장 실패: ${msg.reason ?? ""}`;
          if (redraw)
            redraw("");
          return;
        case "receipt": {
          diag.receipts++;
          const r = msg.receipt;
          receipts[r.id] = r;
          persist();
          place();
          if (redraw)
            redraw(r.id);
          return;
        }
        case "exact": {
          if (msg.dbg)
            diag.dbg = msg.dbg;
          const r = receipts[msg.id];
          if (!r)
            return;
          if (msg.source === "breakdown") {
            if (msg.ok) {
              r.exact = { ...r.exact ?? {}, ...msg.usage, billed: r.exact?.billed ?? false };
              r.exactState = "ok";
            } else if (!r.exact) {
              r.exactState = "failed";
              r.failReason = msg.reason;
            }
          } else if (msg.ok) {
            r.exact = { cached: r.exact?.cached, ...msg.usage, costUsd: msg.usage.costUsd, billed: true };
            r.exactState = "ok";
          } else {
            r.apiNote = msg.reason;
            if (r.exactState === "pending" && !r.exact) {}
          }
          persist();
          place();
          if (redraw)
            redraw(msg.id);
          return;
        }
      }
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
    d.textContent = [
      `진단 · 백엔드 ${diag.backend ? "연결됨" : "응답 없음"} · 생성 시작 ${diag.started} / 종료 ${diag.ended + diag.stopped} · 영수증 ${diag.receipts} · 버튼 ${diag.chips}`,
      diag.dbg ? `루미버스 사용량 이벤트 ${diag.dbg.events}회 수신 · ${diag.dbg.lastKeys || "-"} · 원본 ${diag.dbg.rawKeys || "-"}` : "",
      ...diag.errors.map((e) => "⚠ " + e)
    ].filter(Boolean).join(`
`);
    return d;
  }
  function openReceipt(r) {
    try {
      modal?.dismiss();
    } catch {}
    modal = ctx.ui.showModal({ title: "청구 내역", width: 380 });
    let showSettings = false;
    let currentId = r?.id ?? "";
    const draw = () => {
      const root = modal.root;
      root.replaceChildren();
      const wrap = el("div", "lvr-wrap");
      const cur = currentId ? receipts[currentId] ?? null : null;
      const top = el("div", "lvr-top");
      if (cur?.exact?.billed)
        top.appendChild(el("span", "lvr-badge ok", "실제 청구"));
      else if (cur?.exactState === "ok")
        top.appendChild(el("span", "lvr-badge ok", "실제 토큰 기준"));
      else if (settings.discount > 0)
        top.appendChild(el("span", "lvr-badge", `${settings.discount}% 할인 적용`));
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
        set.appendChild(el("div", "lvr-k", "나노지피티 API 키 (선택 · 실제 청구액까지 맞추고 싶을 때)"));
        const kr = el("div", "lvr-keyrow");
        const keyInput = document.createElement("input");
        keyInput.type = "password";
        keyInput.autocomplete = "off";
        keyInput.placeholder = hasKey ? "저장됨 (바꾸려면 새 키 입력)" : "sk-nano-…";
        const save = el("button", "lvr-btn", "저장");
        save.addEventListener("click", () => {
          const k = keyInput.value.trim();
          if (!k)
            return;
          keyMsg = "확인 중…";
          try {
            ctx.sendToBackend({ type: "set_key", key: k });
          } catch (e) {
            keyMsg = "전송 실패";
          }
          keyInput.value = "";
          draw();
        });
        kr.append(keyInput, save);
        set.appendChild(kr);
        if (hasKey) {
          const del = el("button", "lvr-btn", "저장된 키 삭제");
          del.addEventListener("click", () => {
            try {
              ctx.sendToBackend({ type: "clear_key" });
            } catch {}
          });
          set.appendChild(del);
        }
        if (keyMsg)
          set.appendChild(el("div", "lvr-hint", keyMsg));
        set.appendChild(el("div", "lvr-hint", "키는 루미버스 서버에 암호화되어 저장되고, 나노지피티 사용량 조회에만 쓰여요. 화면에는 다시 표시되지 않아요."));
        set.appendChild(el("div", "lvr-hr"));
        set.appendChild(el("div", "lvr-k", "키가 없을 때의 추정값 설정"));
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
            place();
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
        wrap.appendChild(set);
        root.appendChild(wrap);
        return;
      }
      if (!cur) {
        wrap.appendChild(el("div", "lvr-empty", "아직 기록된 영수증이 없어요. 응답을 한 번 받아 보세요."));
        wrap.appendChild(diagBox());
        root.appendChild(wrap);
        return;
      }
      const c = cost(cur, settings);
      const ex = cur.exact;
      const inTok = ex ? ex.input : cur.inputTokens;
      const outTok = ex ? ex.output : cur.outputTokens;
      wrap.appendChild(row("모델", cur.model ?? "알 수 없음"));
      wrap.appendChild(row("입력 토큰", inTok == null ? "—" : `${fmt(inTok)} 토큰`));
      wrap.appendChild(row("출력 토큰", `${fmt(outTok)} 토큰`));
      {
        // 글자 수: 새 영수증은 저장된 값, 예전 영수증은 화면에 보이는 본문에서 센다
        let chars = cur.outputChars, noSp = cur.outputCharsNoSpace;
        if (chars == null) {
          try {
            const mid = cur.messageId ?? cur.id;
            const m = mid && ctx.dom.findMessageElement(mid);
            const body = m && m.querySelector('[data-component="MessageContent"]');
            if (body) {
              const t = body.textContent || "";
              chars = [...t].length;
              noSp = [...t.replace(/\s+/g, "")].length;
            }
          } catch {}
        }
        if (chars != null)
          wrap.appendChild(row("출력 글자 수", `${fmt(chars)}자 (공백 제외 ${fmt(noSp ?? chars)}자)`));
      }
      const reasoning = ex ? ex.reasoning : cur.reasoningTokens;
      if (ex?.cached)
        wrap.appendChild(row("캐시된 입력", `${fmt(ex.cached)} 토큰`));
      if (reasoning > 0)
        wrap.appendChild(row("추론 토큰 (출력에 포함)", `${fmt(reasoning)} 토큰`));
      wrap.appendChild(el("div", "lvr-hr"));
      wrap.appendChild(row("달러 (USD)", c.usd == null ? "단가 없음" : `$${c.usd.toFixed(c.usd >= 0.01 ? 4 : 5)}`, "lvr-usd"));
      const krw = el("div", "lvr-krw");
      krw.append(el("span", "lvr-v", "원화 환산"), el("b", "", krwText(c.krw)));
      wrap.appendChild(krw);
      const foot = [];
      if (cur.exact?.billed)
        foot.push("나노지피티가 집계한 실제 청구 기준이에요.");
      else if (cur.exactState === "ok")
        foot.push(`루미버스가 받은 실제 토큰 수 × 나노지피티 단가${(ex?.cached ?? 0) > 0 ? " (캐시 할인 반영)" : ""}${settings.discount > 0 ? ` · ${settings.discount}% 할인` : ""}`);
      else {
        if (c.usd == null)
          foot.push(cur.pricesLoaded ? "이 모델의 단가를 찾지 못했어요. ⚙에서 직접 입력할 수 있어요." : "단가 목록을 불러오지 못했어요.");
        else
          foot.push(`나노지피티 단가로 계산한 추정값이에요${settings.discount > 0 ? ` (${settings.discount}% 할인 적용)` : ""}.`);
        if (cur.exactState === "pending")
          foot.push("실제 사용량을 확인하는 중이에요… (잠시 후 자동으로 바뀌어요)");
        else
          foot.push(`실제 사용량을 받지 못했어요: ${cur.failReason ?? ""}`);
      }
      if (cur.apiNote && !cur.exact?.billed && hasKey)
        foot.push(`청구액 확인: ${cur.apiNote}`);
      foot.push(cur.fx ? `실시간 환율 1$ = ${cur.fx.rate.toLocaleString("ko-KR", { maximumFractionDigits: 1 })}원` : "환율을 불러오지 못했어요.");
      if (cur.stopped)
        foot.push("중간에 멈춘 응답이에요.");
      wrap.appendChild(el("div", "lvr-foot")).innerHTML = foot.map((t) => t.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch])).join("<br>");
      root.appendChild(wrap);
    };
    redraw = (id) => {
      if (!id || id === currentId || !currentId) {
        if (!currentId && id)
          currentId = id;
        try {
          draw();
        } catch {}
      }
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
  const RECEIPT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 17.5v-11"/></svg>';
  // 메시지 하단 버튼 줄(말풍선: BubbleActions, 미니멀: _actions_)을 찾는다.
  // 편집 중에는 편집창에도 비슷한 이름의 줄이 있으므로, 연필 아이콘이 있는 줄만 인정한다.
  function actionBar(element) {
    const bar = element.querySelector('[data-component="BubbleActions"]') || element.querySelector('[class*="_actions_"]');
    if (!bar || !bar.querySelector("svg.lucide-pencil"))
      return null;
    return bar;
  }
  function place() {
    if (!Object.keys(receipts).length)
      return;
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
      const bar = actionBar(element);
      if (!bar)
        continue;
      let btn = bar.querySelector("[data-lvr-act]");
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lvr-act";
        btn.setAttribute("data-lvr-act", "");
        btn.setAttribute("aria-label", "영수증");
        btn.innerHTML = RECEIPT_SVG;
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          openReceipt(receipts[btn.getAttribute("data-lvr-id")] ?? null);
        });
        // 첫 번째 버튼과 두 번째 버튼 사이(복사 ↔ 편집)에 끼워 넣는다.
        const kids = Array.from(bar.children).filter((k) => k.tagName === "BUTTON");
        bar.insertBefore(btn, kids[1] ?? null);
        diag.chips++;
      }
      if (btn.getAttribute("data-lvr-id") !== messageId)
        btn.setAttribute("data-lvr-id", messageId);
      const tip = chipText(r, settings).replace("🧾 ", "영수증 · ");
      const tipFull = r.outputChars != null ? `${tip} · ${fmt(r.outputChars)}자` : tip;
      if (btn.title !== tipFull)
        btn.title = tipFull;
    }
  }
  let raf = 0;
  const schedule = () => {
    if (raf)
      return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      try {
        place();
      } catch (e) {
        note(e);
      }
    });
  };
  const mo = new MutationObserver(schedule);
  mo.observe(document.body, { childList: true, subtree: true });
  disposers.push(() => {
    mo.disconnect();
    if (raf)
      cancelAnimationFrame(raf);
    document.querySelectorAll("[data-lvr-act]").forEach((b) => b.remove());
  });
  setTimeout(place, 400);
  try {
    const action = ctx.ui.registerInputBarAction({ id: "lvr_last", label: "마지막 영수증" });
    action.onClick(() => openReceipt(latest()));
    disposers.push(() => action.destroy());
  } catch (e) {
    note("입력창 메뉴 등록 실패: " + (e?.message ?? e));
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
    redraw = null;
    try {
      ctx.dom.cleanup();
    } catch {}
  };
}
export {
  setup
};
