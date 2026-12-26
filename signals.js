// Bộ máy tín hiệu nến 5M/15M — dùng chung cho quét trực tiếp và backtest.
// Candle: { t (open time ms), o, h, l, c, v }. Chỉ xét nến ĐÃ ĐÓNG.
(function (root) {
  const DEFAULTS = {
    atrMin: 1.3, atrMax: 3,  // range nến tín hiệu theo bội số ATR(14)
    closeZone: 0.25,         // đóng ở 25% trên (long) / dưới (short)
    volMult: 1.5,            // volume ≥ 1.5 × SMA20
    rsiMax: 75, rsiMin: 25,  // không long khi RSI > 75, không short khi RSI < 25
    emaDistATR: 1.5,         // |close − EMA21| ≤ 1.5 × ATR
    pullbackLookback: 6,     // Setup A: trong 6 nến gần nhất đã chạm BB mid
    squeezePct: 0.2,         // Setup B: độ rộng BB ≤ phân vị 20% của 100 nến
    slATR: 0.5,              // SL = đáy/đỉnh nến tín hiệu ∓ 0.5 ATR
    maxRiskATR: 2,           // bỏ lệnh nếu (entry TB − SL) > 2 ATR
    tp1R: 1.5, tp2R: 3,
    sessionFilter: true,
    allowBandWalk: true,     // 1H chạm BB trên/dưới vẫn cho vào nếu đang "bám dải" (bứt phá thật)
    walkRsiMax: 75, walkRsiMin: 25, walkMaxExtATR: 0.5, walkSize: 0.5,
    setups: { A: true, B: true, S1: true, S2: true, S3: true },
    // Short (crypto giảm nhanh, hồi nông → bộ riêng, không đối xứng với Long)
    sMinATR: 1.2, sVol: 1.3, s2MinATR: 1.3, s2Vol: 1.5, s2Lookback: 12, sBounceLookback: 6,
    s2BandTouch: true,       // S2 chỉ tính khi 5M VÀ 15M cùng chạm BB dưới lúc thủng đáy
    sSlATR: 0.3, sMaxRiskATR: 2.5, s2RsiMin: 20,
    sCrashATR: 3, sH1RsiMin: 25, fundingMin: -0.0003, sTimeStopBars: 24,
    feeRate: 0.0008, // phí + trượt giá cả vào lẫn ra (~0.04%×2 taker), trừ vào R của mỗi lệnh trong backtest
    allowMomentum4H: true, m4hRsiMin: 10, m4hRsiMax: 90, m4hSlATR: 0.3, m4hMaxRiskATR: 2, m4hTimeStopBars: 12,
    allowCorrective: true, shortRegime: "all" // shortRegime: "all" | "trend" | "corrective" (dùng cho backtest)
  };

  const sma = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  function emaArr(values, p) {
    const out = new Array(values.length).fill(null);
    if (values.length < p) return out;
    const k = 2 / (p + 1);
    let e = sma(values.slice(0, p));
    out[p - 1] = e;
    for (let i = p; i < values.length; i++) { e = values[i] * k + e * (1 - k); out[i] = e; }
    return out;
  }
  function rsiArr(values, p = 14) {
    const out = new Array(values.length).fill(null);
    if (values.length < p + 1) return out;
    let g = 0, l = 0;
    for (let i = 1; i <= p; i++) { const d = values[i] - values[i - 1]; if (d >= 0) g += d; else l -= d; }
    let ag = g / p, al = l / p;
    out[p] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    for (let i = p + 1; i < values.length; i++) {
      const d = values[i] - values[i - 1];
      ag = (ag * (p - 1) + Math.max(d, 0)) / p; al = (al * (p - 1) + Math.max(-d, 0)) / p;
      out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    }
    return out;
  }
  function atrArr(c, p = 14) { // Wilder
    const out = new Array(c.length).fill(null);
    if (c.length < p + 1) return out;
    const tr = c.map((k, i) => (i === 0 ? k.h - k.l : Math.max(k.h - k.l, Math.abs(k.h - c[i - 1].c), Math.abs(k.l - c[i - 1].c))));
    let a = sma(tr.slice(1, p + 1));
    out[p] = a;
    for (let i = p + 1; i < c.length; i++) { a = (a * (p - 1) + tr[i]) / p; out[i] = a; }
    return out;
  }
  function bbArr(values, p = 20, m = 2) {
    return values.map((_, i) => {
      if (i < p - 1) return null;
      const s = values.slice(i - p + 1, i + 1), mid = sma(s);
      const sd = Math.sqrt(s.reduce((a, x) => a + (x - mid) ** 2, 0) / p);
      const upper = mid + m * sd, lower = mid - m * sd;
      return { mid, upper, lower, width: mid ? (upper - lower) / mid : 0, pctB: upper === lower ? 0.5 : (values[i] - lower) / (upper - lower) };
    });
  }
  // Tính sẵn chỉ báo cho cả chuỗi nến (gọi 1 lần, dùng cho mọi chỉ số i).
  function prepare(candles) {
    const closes = candles.map((k) => k.c);
    return { candles, closes, ema9: emaArr(closes, 9), ema21: emaArr(closes, 21), rsi: rsiArr(closes, 14), atr: atrArr(candles, 14), bb: bbArr(closes, 20, 2), vol: candles.map((k) => k.v) };
  }

  // Giờ nhiễu (theo giờ ĐÓNG nến, UTC): funding 00/08/16 ±10', tin Mỹ 12:30/13:30 ±15', thanh khoản thấp 20:00–23:00 UTC (03–06h VN).
  function sessionBlock(closeMs) {
    const d = new Date(closeMs), m = d.getUTCHours() * 60 + d.getUTCMinutes();
    const near = (center, w) => Math.min(Math.abs(m - center), 1440 - Math.abs(m - center)) <= w;
    if ([0, 480, 960].some((x) => near(x, 10))) return "gần giờ funding";
    if ([750, 810].some((x) => near(x, 15))) return "giờ ra tin Mỹ";
    if (m >= 1200 && m < 1380) return "thanh khoản thấp (03–06h VN)";
    return null;
  }

  // Pha của một khung: giá phải nằm đúng phía EMA21, và EMA9 xác nhận (đã cắt hoặc đang dốc cùng chiều).
  // Chỉ dùng giao cắt EMA9/21 thì rất trễ: sau đợt tăng dài, giá đã thủng EMA21 và chạm BB dưới mà vẫn ghi "tăng".
  function trendDir(close, e9, e9prev, e21) {
    if (close == null || e9 == null || e21 == null) return "sideway";
    const slope = e9prev == null ? 0 : e9 - e9prev;
    if (close < e21 && (e9 < e21 || slope < 0)) return "giam";
    if (close > e21 && (e9 > e21 || slope > 0)) return "tang";
    return "sideway";
  }
  // "1D tăng · 4H giảm · 1H giảm" — hướng từng khung để biết khung nào đang lệch pha.
  const DIR_VI = { tang: "tăng", giam: "giảm", sideway: "đi ngang" };
  function dirsLine(htf, tfs) {
    const map = { "1D": htf.d1Dir, "4H": htf.h4Dir, "1H": htf.h1Dir };
    return tfs.map((tf) => `${tf} ${DIR_VI[map[tf]] || "?"}`).join(" · ");
  }
  function notInPhase(htf, want, tfs = ["1D", "4H", "1H"]) {
    return `${tfs.join("/")} chưa đồng pha ${want} (${dirsLine(htf, tfs)})`;
  }
  // Giá ở dải ngoài khung lớn: chỉ cho vào nếu MỌI khung đang ở dải ngoài đều "bám dải" (xu hướng mạnh thật), ½ khối lượng.
  function chaseCheck(chase, dir, htf, o) {
    const band = dir === "long" ? "BB trên" : "BB dưới";
    if (!o.allowBandWalk) return { ok: false, why: `giá đang kéo giãn sát ${band} (${chase.join(",")})` };
    const walks = { "1H": dir === "long" ? htf.walkLong : htf.walkShort, "4H": dir === "long" ? htf.walk4hLong : htf.walk4hShort, "1D": dir === "long" ? htf.walk1dLong : htf.walk1dShort };
    for (const tf of chase) {
      const w = walks[tf];
      if (!w || !w.ok) return { ok: false, why: w && w.why ? `${tf} ở ${band} nhưng quá đà: ${w.why}` : `${tf} ở ${band}, chưa bám dải` };
    }
    return { ok: true };
  }
  // Bám dải 1H: dải đang mở rộng (so với 3 nến trước), RSI chưa cực đoan, giá không vọt xa khỏi dải.
  function bandWalk(P1, idx, side, o) {
    const bb = P1.bb[idx], prev = P1.bb[idx - 3], rsi = P1.rsi[idx], atr = P1.atr[idx], c = P1.closes[idx];
    if (!bb || !prev || rsi == null || atr == null) return { ok: false, why: "thiếu dữ liệu 1H" };
    if (bb.width <= prev.width) return { ok: false, why: "dải BB 1H không mở rộng" };
    if (side === "long" && rsi > o.walkRsiMax) return { ok: false, why: `RSI 1H ${rsi.toFixed(0)} > ${o.walkRsiMax}` };
    if (side === "short" && rsi < o.walkRsiMin) return { ok: false, why: `RSI 1H ${rsi.toFixed(0)} < ${o.walkRsiMin}` };
    const ext = side === "long" ? (c - bb.upper) / atr : (bb.lower - c) / atr;
    if (ext > o.walkMaxExtATR) return { ok: false, why: `giá vọt ${ext.toFixed(1)}×ATR khỏi dải 1H` };
    return { ok: true };
  }
  // htf: { up, down, chaseUp: [labels], chaseDown: [labels], walkLong, walkShort: {ok, why}, h1Upper, h1Lower, h1RejectUpper }
  function evaluate(P, i, htf, tfMinutes, opt) {
    const o = { ...DEFAULTS, ...opt, setups: { ...DEFAULTS.setups, ...(opt && opt.setups) } };
    const k = P.candles[i], atr = P.atr[i], bb = P.bb[i], prevBB = P.bb[i - 1], rsi = P.rsi[i], e21 = P.ema21[i];
    const res = { i, t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, atr, rsi, side: null, setup: null, why: [], plan: null };
    if (atr == null || !bb || !prevBB || rsi == null || e21 == null || i < 100) { res.why.push("thiếu dữ liệu"); return res; }
    const range = k.h - k.l, pos = range > 0 ? (k.c - k.l) / range : 0.5;
    res.range = range; res.pos = pos; res.atrMult = range / atr;
    const volAvg = sma(P.vol.slice(i - 20, i)); res.volMult = volAvg ? k.v / volAvg : 0;
    const closeTop = pos >= 1 - o.closeZone, closeBottom = pos <= o.closeZone;
    const dir = closeTop ? "long" : closeBottom ? "short" : null;

    if (closeBottom) return evaluateShort(P, i, htf, tfMinutes, o, res);
    // 1) Độ lớn nến
    if (res.atrMult < o.atrMin) res.why.push(`range ${res.atrMult.toFixed(1)}×ATR < ${o.atrMin}`);
    else if (res.atrMult > o.atrMax) res.why.push(`nến quá lớn ${res.atrMult.toFixed(1)}×ATR (tin/thanh lý)`);
    if (res.why.length) return res;
    if (!dir) { res.why.push(`đóng giữa nến (${Math.round(pos * 100)}%)`); return res; }
    // 2) Xu hướng khung lớn
    if (dir === "long" && !htf.up) { res.why.push(notInPhase(htf, "tăng")); return res; }
    if (dir === "short" && !htf.down) { res.why.push(notInPhase(htf, "giảm")); return res; }
    // Chase: 4H/1D ở dải ngoài luôn chặn; riêng 1H được miễn nếu đang bám dải (lệnh Momentum, ½ khối lượng).
    const chase = dir === "long" ? (htf.chaseUp || []) : (htf.chaseDown || []);
    if (chase.length) {
      const c = chaseCheck(chase, dir, htf, o);
      if (c.ok) res.momentum = true; else { res.why.push(c.why); return res; }
    }

    {
      // 3) Volume
      if (res.volMult < o.volMult) { res.why.push(`volume ${res.volMult.toFixed(1)}× < ${o.volMult}×`); return res; }
      // 4) Chống đu đỉnh / bắt đáy
      if (dir === "long" && rsi > o.rsiMax) { res.why.push(`RSI ${rsi.toFixed(0)} > ${o.rsiMax}`); return res; }
      if (dir === "short" && rsi < o.rsiMin) { res.why.push(`RSI ${rsi.toFixed(0)} < ${o.rsiMin}`); return res; }
      // 5) Setup A (pullback lấy lại BB mid) / B (bứt phá sau nén)
      const look = P.candles.slice(i - o.pullbackLookback + 1, i + 1);
      const lookBB = P.bb.slice(i - o.pullbackLookback + 1, i + 1);
      const pulledBack = dir === "long" ? look.some((x, j) => x.l <= lookBB[j].mid) : look.some((x, j) => x.h >= lookBB[j].mid);
      const reclaimed = dir === "long" ? k.c > bb.mid : k.c < bb.mid;
      const widths = P.bb.slice(i - 100, i).filter(Boolean).map((b) => b.width).sort((a, b) => a - b);
      const squeeze = widths.length > 50 && prevBB.width <= widths[Math.floor(widths.length * o.squeezePct)];
      const broke = dir === "long" ? k.c > bb.upper : k.c < bb.lower;
      if (o.setups.B && squeeze && broke) res.setup = "B";      // B cụ thể hơn nên xét trước
      else if (o.setups.A && pulledBack && reclaimed) res.setup = "A";
      else { res.why.push(dir === "long" ? "không phải pullback-lấy lại BB mid / bứt phá sau nén" : "không phải hồi-từ chối BB mid / thủng sau nén"); return res; }
      // Nến bứt phá (B) tự nhiên đi xa EMA21 hơn nên được nới thêm 1 ATR.
      const maxDist = o.emaDistATR + (res.setup === "B" ? 1 : 0);
      if (Math.abs(k.c - e21) > maxDist * atr) { res.why.push(`cách EMA21 ${(Math.abs(k.c - e21) / atr).toFixed(1)}×ATR > ${maxDist}`); res.setup = null; return res; }
      // 6) Giờ nhiễu
      if (o.sessionFilter) { const s = sessionBlock(k.t + tfMinutes * 60000); if (s) { res.why.push(s); return res; } }
    }

    // Kế hoạch lệnh: 3 phần — giá đóng, hồi 50% nến, BB mid (hoặc sâu thêm 0.25 ATR nếu BB mid quá xa/ngược phía).
    const sgn = dir === "long" ? 1 : -1;
    const e1 = k.c, e2 = k.c - sgn * 0.5 * range;
    let e3 = bb.mid;
    if (sgn * (e2 - e3) <= 0 || Math.abs(e2 - e3) > atr) e3 = e2 - sgn * 0.25 * atr;
    const entry = (e1 + e2 + e3) / 3;
    const sl = dir === "long" ? k.l - o.slATR * atr : k.h + o.slATR * atr;
    const risk = Math.abs(entry - sl);
    if (risk > o.maxRiskATR * atr) { res.why.push(`SL quá xa (${(risk / atr).toFixed(1)}×ATR)`); return res; }
    const tp1 = entry + sgn * o.tp1R * risk;
    let tp2 = entry + sgn * o.tp2R * risk;
    // BB 1H là vùng cản: nếu nằm giữa TP1 và 3R thì chốt TP2 sớm tại đó.
    const h1Band = dir === "long" ? htf.h1Upper : htf.h1Lower;
    if (h1Band && sgn * (h1Band - tp1) > 0 && sgn * (tp2 - h1Band) > 0) tp2 = h1Band;
    // Vùng cản nằm sát ngay sau TP1 (TP2 cách TP1 < 0.5R) → không có TP2 thật: chốt hết ở TP1.
    const tp2Merged = Math.abs(tp2 - tp1) < 0.5 * risk ? (dir === "long" ? "BB trên 1H" : "BB dưới 1H") : null;
    if (tp2Merged) tp2 = tp1;
    res.side = dir;
    res.plan = { entries: [e1, e2, e3], entry, sl, tp1, tp2, risk, rr1: o.tp1R, rr2: Math.abs(tp2 - entry) / risk, slFromClose: Math.abs(e1 - sl), sizeFactor: res.momentum ? o.walkSize : 1, tp2Merged };
    return res;
  }

  // ---- SHORT: 1D/4H/1H giảm (xu hướng) + 15M giảm (đà) + 5M hồi lên rồi bị đạp xuống (điểm vào) ----
  // S3: 1H vừa chạm BB trên rồi thất bại · S1: hồi chạm EMA21/BB mid bị từ chối · S2: thủng đáy 12 nến (½ khối lượng).
  function evaluateShort(P, i, htf, tfMinutes, o, res) {
    const k = P.candles[i], atr = P.atr[i], bb = P.bb[i], e21 = P.ema21[i], rsi = P.rsi[i];
    const no = (w) => { res.why.push(w); return res; };
    if (res.atrMult > o.atrMax) return no(`nến quá lớn ${res.atrMult.toFixed(1)}×ATR (tin/thanh lý)`);
    if (res.atrMult < o.sMinATR) return no(`range ${res.atrMult.toFixed(1)}×ATR < ${o.sMinATR}`);
    // Xu hướng & đà
    // Chế độ: THUẬN XU HƯỚNG (1D/4H/1H giảm) hoặc ĐIỀU CHỈNH (1D còn tăng nhưng giá đã thủng BB mid 1D, 4H/1H giảm).
    let corrective = false;
    if (!htf.down) {
      const corrOk = htf.d1Dir === "tang" && htf.h4Dir === "giam" && htf.h1Dir === "giam" && htf.d1Mid != null && k.c < htf.d1Mid;
      if (!corrOk || !o.allowCorrective) {
        if (htf.d1Dir === "tang" && htf.h4Dir === "giam" && htf.h1Dir === "giam" && htf.d1Mid != null && k.c >= htf.d1Mid) return no("1D tăng, giá chưa thủng BB mid 1D");
        return no(notInPhase(htf, "giảm"));
      }
      corrective = true;
    }
    if (o.shortRegime === "trend" && corrective) return no("chỉ đo short thuận xu hướng");
    if (o.shortRegime === "corrective" && !corrective) return no("chỉ đo short điều chỉnh");
    res.corrective = corrective;
    if (htf.m15Down === false) return no("15M chưa giảm");
    if (htf.h1Close != null && htf.h1Ema21 != null && htf.h1Close >= htf.h1Ema21) return no("giá 1H còn trên EMA21");
    // Bộ lọc riêng của Short
    if (htf.funding != null && htf.funding <= o.fundingMin) return no(`funding ${(htf.funding * 100).toFixed(3)}% quá âm (dễ bị ép short)`);
    if (htf.h1Rsi != null && htf.h1Rsi < o.sH1RsiMin) return no(`RSI 1H ${htf.h1Rsi.toFixed(0)} < ${o.sH1RsiMin} (quá bán)`);
    for (let j = i - 3; j < i; j++) { const x = P.candles[j], a = P.atr[j - 1]; if (a && x.h - x.l > o.sCrashATR * a) return no("vừa có cú sập lớn (nến quá lớn gần đây)"); } // so với ATR trước nến sập
    const chase = htf.chaseDown || [];
    if (chase.length) { const c = chaseCheck(chase, "short", htf, o); if (!c.ok) return no(c.why); }
    const h1AtLower = chase.length > 0; // đang bám dải 1H/4H → ½ khối lượng
    // Nhịp hồi trong 6 nến trước nến tín hiệu
    const prev = P.candles.slice(i - o.sBounceLookback, i);
    const bounceHigh = Math.max(...prev.map((x) => x.h), k.h);
    const touched = prev.some((x, j) => { const n = i - o.sBounceLookback + j; return x.h >= Math.min(P.ema21[n], P.bb[n].mid); });
    const prior12Low = Math.min(...P.candles.slice(i - o.s2Lookback, i).map((x) => x.l));
    // Ứng viên theo thứ tự ưu tiên S3 → S1 → S2; lấy setup đầu tiên có rủi ro hợp lệ (S1/S3 SL trên đỉnh hồi có thể quá xa trong khi S2 vẫn hợp lệ).
    const rsiOk = rsi >= o.rsiMin, rsi2Ok = rsi >= o.s2RsiMin; // S1/S3 vào sau nhịp hồi: RSI ≥ 25; S2 thủng đáy: ≥ 20
    const cands = [];
    if (o.setups.S3 && htf.h1RejectUpper && res.volMult >= o.sVol && k.c < e21 && rsiOk) cands.push(["S3", bounceHigh + o.sSlATR * atr]);
    if (o.setups.S1 && touched && k.c < e21 && res.volMult >= o.sVol && rsiOk) cands.push(["S1", bounceHigh + o.sSlATR * atr]);
    // Điều chỉnh: không dùng S2 — 1D còn tăng thì thủng đáy rất dễ là bẫy.
    // S2 là đánh theo đà phá đáy nên cả nến tín hiệu và 15M phải đang ở BB dưới; thủng đáy giữa dải thường chỉ là nhiễu.
    let s2Band = null;
    if (o.setups.S2 && !corrective && k.c < prior12Low && res.atrMult >= o.s2MinATR && res.volMult >= o.s2Vol && rsi2Ok) {
      if (o.s2BandTouch && k.l > bb.lower) s2Band = `thủng đáy nhưng ${tfMinutes === 15 ? "15M" : "5M"} chưa chạm BB dưới`;
      else if (o.s2BandTouch && htf.m15TouchLower === false) s2Band = "thủng đáy nhưng 15M chưa chạm BB dưới";
      else cands.push(["S2", k.h + o.sSlATR * atr]);
    }
    if (!cands.length) {
      if (s2Band) return no(s2Band);
      if (!rsi2Ok || (!rsiOk && !(k.c < prior12Low))) return no(`RSI ${rsi.toFixed(0)} quá thấp`);
      if (res.volMult < o.sVol) return no(`volume ${res.volMult.toFixed(1)}× < ${o.sVol}×`);
      return no(touched ? "chưa đóng dưới EMA21" : "chưa có nhịp hồi chạm EMA21/BB mid, chưa thủng đáy 12 nến");
    }
    if (o.sessionFilter) { const s = sessionBlock(k.t + tfMinutes * 60000); if (s) return no(s); }
    if (h1AtLower) res.momentum = true;
    // Vào 3 phần: giá đóng / hồi 1/3 nến / EMA21 (hoặc +0.25 ATR nếu EMA21 xa hay ở dưới)
    const e1 = k.c, e2 = k.c + res.range / 3;
    let lastRisk = null;
    for (const [setup, sl] of cands) {
      let e3 = e21;
      if (e3 <= e2 || e3 - e2 > atr) e3 = e2 + 0.25 * atr;
      if (e3 >= sl) e3 = (e2 + sl) / 2;
      const entry = (e1 + e2 + e3) / 3, risk = sl - entry;
      if (risk <= 0 || risk > o.sMaxRiskATR * atr) { lastRisk = risk / atr; continue; }
      const tp1 = entry - o.tp1R * risk;
      let tp2 = entry - o.tp2R * risk;
      let cap = null;
      if (htf.h1Lower && htf.h1Lower < tp1 && htf.h1Lower > tp2) { tp2 = htf.h1Lower; cap = "BB dưới 1H"; }
      if (corrective && htf.d1Lower != null) {
        // Điều chỉnh: BB dưới 1D là vùng đỡ của xu hướng tăng → TP2 không vượt quá; TP1 cũng phải trước nó.
        if (tp1 <= htf.d1Lower) { return no(`TP1 vượt BB dưới 1D (${htf.d1Lower.toFixed(2)})`); }
        if (tp2 < htf.d1Lower) { tp2 = htf.d1Lower; cap = "BB dưới 1D"; }
      }
      // Vùng đỡ nằm sát ngay sau TP1 (TP2 cách TP1 < 0.5R) → không có TP2 thật: chốt hết ở TP1.
      const tp2Merged = tp1 - tp2 < 0.5 * risk ? cap || "vùng đỡ" : null;
      if (tp2Merged) tp2 = tp1;
      res.setup = setup;
      res.side = "short";
      res.plan = { entries: [e1, e2, e3], entry, sl, tp1, tp2, risk, rr1: o.tp1R, rr2: (entry - tp2) / risk, slFromClose: sl - e1,
        sizeFactor: setup === "S2" || res.momentum || corrective ? o.walkSize : 1, timeStopBars: o.sTimeStopBars, partialTP1: tp2Merged ? 0 : 0.5, corrective, tp2Merged,
        // S2: giá đóng lại trên cả đáy vừa thủng lẫn vùng vào → phá đáy thất bại, kế hoạch hết giá trị.
        ...(setup === "S2" ? { failAbove: Math.max(prior12Low, e3), bandTouch: !!o.s2BandTouch } : {}) };
      return res;
    }
    return no(`SL quá xa (${lastRisk.toFixed(1)}×ATR)`);
    return res;
  }

  // ---- MOMENTUM 4H/1H: không chờ 1D. 4H + 1H cùng hướng, 15M + 5M cùng hướng và CÙNG CHẠM BB
  // (BB dưới → SHORT, BB trên → LONG). Vào theo đà nên ½ khối lượng, thoát sau 1 giờ nếu chưa TP1.
  // m15: { dir, touchLower, touchUpper } của nến 15M đã đóng gần nhất.
  function evaluateMomentum(P, i, m15, htf, tfMinutes, opt) {
    const o = { ...DEFAULTS, ...opt };
    const k = P.candles[i], atr = P.atr[i], bb = P.bb[i], rsi = P.rsi[i], e9 = P.ema9[i], e21 = P.ema21[i];
    const res = { i, t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, atr, rsi, side: null, setup: null, why: [], plan: null, engine: "m4h" };
    const no = (w) => { res.why.push(w); return res; };
    if (!o.allowMomentum4H) return no("đang tắt");
    if (atr == null || !bb || rsi == null || e9 == null || e21 == null) return no("thiếu dữ liệu");
    const range = k.h - k.l; res.range = range; res.atrMult = range / atr; res.pos = range > 0 ? (k.c - k.l) / range : 0.5;
    const volAvg = sma(P.vol.slice(i - 20, i)); res.volMult = volAvg ? k.v / volAvg : 0;
    const dir5 = trendDir(k.c, e9, P.ema9[i - 3], e21);
    // Chỉ dùng cho SHORT: 4H + 1H giảm, 5M + 15M cùng chạm BB dưới.
    if (!(htf.h4Dir === "giam" && htf.h1Dir === "giam")) return no(notInPhase(htf, "giảm", ["4H", "1H"]));
    // 4H và 1H phải đang CHẠM / BÁM BB dưới — chỉ "đang giảm" mà giá còn xa dải thì chưa phải lúc short theo đà.
    if (!htf.h4TouchLower && !htf.h1TouchLower) return no("4H và 1H chưa chạm BB dưới");
    if (!htf.h4TouchLower) return no("4H chưa chạm BB dưới");
    if (!htf.h1TouchLower) return no("1H chưa chạm BB dưới");
    const htfSide = "short";
    const want = htfSide === "short" ? "giam" : "tang";
    if (m15.dir !== want) return no(`15M chưa ${want === "giam" ? "giảm" : "tăng"}`);
    if (dir5 !== want) return no(`5M chưa ${want === "giam" ? "giảm" : "tăng"}`);
    // "Cùng chạm" = trong 30 phút gần nhất: 5M chạm ở 1 trong 2 nến gần nhất (15M tương tự, xem m15Info),
    // và nến 5M vừa đóng vẫn ở phía yếu của BB mid (đà chưa bị bẻ gãy).
    const t5 = [i, i - 1].some((j) => P.bb[j] && (htfSide === "short" ? P.candles[j].l <= P.bb[j].lower : P.candles[j].h >= P.bb[j].upper));
    const t15 = htfSide === "short" ? m15.touchLower : m15.touchUpper;
    const band = htfSide === "short" ? "BB dưới" : "BB trên";
    if (!t5 && !t15) return no(`5M và 15M chưa chạm ${band}`);
    if (!t5) return no(`5M chưa chạm ${band}`);
    if (!t15) return no(`15M chưa chạm ${band}`);
    if (htfSide === "short" ? k.c >= bb.mid : k.c <= bb.mid) return no("5M đã hồi qua BB mid");
    // Nến 5M tín hiệu phải là nến GIẢM, đóng ở 40% dưới — không short trên nến xanh / nến rút chân.
    if (k.c >= k.o) return no("nến 5M đóng xanh (chưa có lực bán)");
    if (res.pos > 0.4) return no(`nến 5M đóng cao (${Math.round(res.pos * 100)}%)`);
    // Chốt an toàn tối thiểu
    if (res.atrMult > o.atrMax) return no(`nến quá lớn ${res.atrMult.toFixed(1)}×ATR (tin/thanh lý)`);
    // Momentum vào giữa cú chạy mạnh: nến lớn trước đó là bình thường → không chặn; chỉ bỏ khi chính nến tín hiệu > 3×ATR.
    if (htfSide === "short" && rsi < o.m4hRsiMin) return no(`RSI 5M ${rsi.toFixed(0)} < ${o.m4hRsiMin} (quá bán cực độ)`);
    if (htfSide === "long" && rsi > o.m4hRsiMax) return no(`RSI 5M ${rsi.toFixed(0)} > ${o.m4hRsiMax} (quá mua cực độ)`);
    if (htfSide === "short" && htf.funding != null && htf.funding <= o.fundingMin) return no(`funding ${(htf.funding * 100).toFixed(3)}% quá âm`);
    if (o.sessionFilter) { const s = sessionBlock(k.t + tfMinutes * 60000); if (s) return no(s); }
    // Kế hoạch: vào 3 phần (giá đóng / hồi 1/3 nến / hồi 0.25 ATR nữa).
    // SL: lệnh theo đà gãy khi giá lấy lại EMA9 5M → SL = max(đỉnh nến, EMA9) + 0.3 ATR (Long: min(đáy, EMA9) − 0.3 ATR).
    const sgn = htfSide === "long" ? 1 : -1;
    // Giá rơi/tăng nhanh làm EMA9 tụt xa → giới hạn mốc SL không quá 1 ATR ngoài đỉnh/đáy nến tín hiệu.
    const sl = htfSide === "short" ? Math.min(Math.max(k.h, e9), k.h + atr) + o.m4hSlATR * atr : Math.max(Math.min(k.l, e9), k.l - atr) - o.m4hSlATR * atr;
    const e1 = k.c, e2 = k.c - sgn * range / 3;
    let e3 = e2 - sgn * 0.25 * atr;
    if (sgn * (e3 - sl) <= 0) e3 = (e2 + sl) / 2;
    const entry = (e1 + e2 + e3) / 3, risk = sgn * (entry - sl);
    if (risk <= 0 || risk > o.m4hMaxRiskATR * atr) return no(`SL quá xa (${(risk / atr).toFixed(1)}×ATR)`);
    const tp1 = entry + sgn * o.tp1R * risk, tp2 = entry + sgn * o.tp2R * risk;
    res.side = htfSide; res.setup = "M4H";
    res.d1Against = htf.d1Dir && htf.d1Dir !== want;
    res.plan = { entries: [e1, e2, e3], entry, sl, tp1, tp2, risk, rr1: o.tp1R, rr2: o.tp2R, slFromClose: Math.abs(e1 - sl),
      sizeFactor: o.walkSize, timeStopBars: o.m4hTimeStopBars, partialTP1: 0.5, momentum4h: true };
    return res;
  }

  // Kết quả lệnh sau tín hiệu: vào ở giá đóng, SL như kế hoạch nhưng tính từ giá đóng, TP = tp1R × rủi ro. Nến chạm cả 2 → tính SL (thận trọng).
  function outcome(candles, i, sig, tp1R, maxBars = (sig.plan && sig.plan.timeStopBars) || 48) {
    const sgn = sig.side === "long" ? 1 : -1, entry = sig.c, sl = sig.plan.sl, risk = Math.abs(entry - sl), tp = entry + sgn * tp1R * risk;
    for (let j = i + 1; j < Math.min(candles.length, i + 1 + maxBars); j++) {
      const k = candles[j];
      const hitSL = sgn > 0 ? k.l <= sl : k.h >= sl, hitTP = sgn > 0 ? k.h >= tp : k.l <= tp;
      if (hitSL) return { r: -1, bars: j - i, exit: "SL" };
      if (hitTP) return { r: tp1R, bars: j - i, exit: "TP" };
    }
    if (i + maxBars >= candles.length) return null; // chưa đủ dữ liệu sau tín hiệu để biết kết quả
    const last = candles[i + maxBars];
    return { r: (sgn * (last.c - entry)) / risk, bars: maxBars, exit: "Hết giờ" };
  }

  // Xu hướng / %B khung lớn tại thời điểm t, chỉ dùng nến khung lớn đã đóng trước t.
  function htfLookup(candles, tfMinutes) {
    const P = prepare(candles), e9 = emaArr(P.closes, 9);
    return (t) => {
      let lo = 0, hi = candles.length - 1, idx = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (candles[mid].t + tfMinutes * 60000 <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
      if (idx < 21) return null;
      const dir = trendDir(P.closes[idx], e9[idx], e9[idx - 3], P.ema21[idx]);
      return { dir, bb: P.bb[idx], idx, P };
    };
  }

  // Ngữ cảnh khung lớn tại thời điểm t (chỉ dùng nến khung lớn đã đóng trước t) — dùng chung cho backtest và soi lại.
  function htfAt(L1, L4, LD, L15, tClose, o) {
    const a = L1(tClose), b = L4(tClose), d = LD(tClose);
    if (!a || !b || !d) return null;
    const chaseUp = [["1H", a], ["4H", b], ["1D", d]].filter(([, x]) => x.bb && x.bb.pctB >= 0.95).map(([n]) => n);
    const chaseDown = [["1H", a], ["4H", b], ["1D", d]].filter(([, x]) => x.bb && x.bb.pctB <= 0.05).map(([n]) => n);
    let h1RejectUpper = false;
    for (let j = a.idx; j >= a.idx - 1; j--) if (a.P.bb[j] && a.P.candles[j].h >= a.P.bb[j].upper) h1RejectUpper = true;
    const q = L15 && L15(tClose);
    const htf = { up: a.dir === "tang" && b.dir === "tang" && d.dir === "tang", down: a.dir === "giam" && b.dir === "giam" && d.dir === "giam", chaseUp, chaseDown,
      walkLong: bandWalk(a.P, a.idx, "long", o), walkShort: bandWalk(a.P, a.idx, "short", o),
      walk4hLong: bandWalk(b.P, b.idx, "long", o), walk4hShort: bandWalk(b.P, b.idx, "short", o),
      walk1dLong: bandWalk(d.P, d.idx, "long", o), walk1dShort: bandWalk(d.P, d.idx, "short", o),
      h1Upper: a.bb && a.bb.upper, h1Lower: a.bb && a.bb.lower, h1RejectUpper,
      d1Dir: d.dir, h4Dir: b.dir, h1Dir: a.dir, d1Mid: d.bb && d.bb.mid, d1Lower: d.bb && d.bb.lower,
      m15Down: q ? q.dir === "giam" : undefined, m15Dir: q ? q.dir : undefined,
      h1Close: a.P.closes[a.idx], h1Ema21: a.P.ema21[a.idx], h1Rsi: a.P.rsi[a.idx],
      funding: null }; // Binance không trả funding lịch sử theo nến → bỏ qua bộ lọc funding khi xem lại quá khứ
    return { htf, q, a, b };
  }
  // Đáy của nến khung lớn đang chạy, tính từ các nến 5M đã đóng (không nhìn trước tương lai).
  function partialLow(c5, i, L, tfMin) {
    const start = L.P.candles[L.idx].t + tfMin * 60000;
    let m = Infinity;
    for (let j = i; j >= 0 && c5[j].t >= start; j--) m = Math.min(m, c5[j].l);
    return m === Infinity ? null : m;
  }
  function addHtfTouches(ctx, c5, i) {
    ctx.htf.h1TouchLower = touchLowerHTF(ctx.a.P, ctx.a.idx, partialLow(c5, i, ctx.a, 60));
    ctx.htf.h4TouchLower = touchLowerHTF(ctx.b.P, ctx.b.idx, partialLow(c5, i, ctx.b, 240));
    if (ctx.q) ctx.htf.m15TouchLower = touchLowerHTF(ctx.q.P, ctx.q.idx, partialLow(c5, i, ctx.q, 15));
    return ctx;
  }
  // Khung lớn "chạm BB dưới": 1 trong 2 nến đã đóng gần nhất chạm, hoặc nến đang chạy (đáy tạm tính) đã xuống dưới dải.
  function touchLowerHTF(P, idx, partialLow) {
    if (idx == null || idx < 0 || !P.bb[idx]) return false;
    if ([idx, idx - 1].some((j) => j >= 0 && P.bb[j] && P.candles[j].l <= P.bb[j].lower)) return true;
    return partialLow != null && partialLow <= P.bb[idx].lower;
  }
  // 15M "chạm" nếu 1 trong 2 nến 15M đã đóng gần nhất chạm dải.
  const touch15 = (P15, idx) => {
    const js = [idx, idx - 1].filter((j) => j >= 0 && P15.bb[j]);
    return { touchLower: js.some((j) => P15.candles[j].l <= P15.bb[j].lower), touchUpper: js.some((j) => P15.candles[j].h >= P15.bb[j].upper) };
  };
  const m15Info = (q) => ({ dir: q.dir, ...touch15(q.P, q.idx) });

  // Soi lại: với từng nến 5M đã đóng trong [from, to], app sẽ quyết định gì và vì sao.
  function replay(c5, h1, h4, d1, m15, from, to, opt) {
    const P = prepare(c5), L1 = htfLookup(h1, 60), L4 = htfLookup(h4, 240), LD = htfLookup(d1, 1440), L15 = htfLookup(m15, 15);
    const o = { ...DEFAULTS, ...opt }, rows = [];
    for (let i = 100; i < c5.length; i++) {
      const tClose = c5[i].t + 5 * 60000;
      if (c5[i].t < from || c5[i].t > to) continue;
      const ctx = htfAt(L1, L4, LD, L15, tClose, o);
      if (!ctx) continue;
      addHtfTouches(ctx, c5, i);
      const main = evaluate(P, i, ctx.htf, 5, o);
      const mom = ctx.q ? evaluateMomentum(P, i, m15Info(ctx.q), ctx.htf, 5, o) : { side: null, why: ["thiếu 15M"] };
      rows.push({ t: c5[i].t, o: c5[i].o, h: c5[i].h, l: c5[i].l, c: c5[i].c, main, mom,
        dirs: { d1: ctx.htf.d1Dir, h4: ctx.htf.h4Dir, h1: ctx.htf.h1Dir, m15: ctx.htf.m15Dir }, chaseDown: ctx.htf.chaseDown, chaseUp: ctx.htf.chaseUp });
    }
    return rows;
  }

  function backtest(c5, h1, h4, d1, opt, tfMinutes = 5, m15 = null) {
    const P = prepare(c5), L1 = htfLookup(h1, 60), L4 = htfLookup(h4, 240), LD = htfLookup(d1, 1440), L15 = m15 ? htfLookup(m15, 15) : null;
    const o = { ...DEFAULTS, ...opt };
    const trades = [], why = {};
    let busyUntil = -1;
    for (let i = 100; i < c5.length - 1; i++) {
      if (i <= busyUntil) continue; // không chồng lệnh
      const tClose = c5[i].t + tfMinutes * 60000;
      const ctx = htfAt(L1, L4, LD, L15, tClose, o);
      if (!ctx) continue;
      addHtfTouches(ctx, c5, i);
      const { htf, q } = ctx;
      let sig;
      if (o.engine === "m4h") {
        if (!q) continue;
        sig = evaluateMomentum(P, i, m15Info(q), htf, tfMinutes, o);
      } else sig = evaluate(P, i, htf, tfMinutes, o);
      if (!sig.side) {
        // Chỉ đếm nến có hướng phù hợp (Long: đóng nửa trên; Short: đóng nửa dưới) để biết điều kiện nào chặn nhiều nhất.
        const side = o.engine === "m4h" ? o.only : sig.pos >= 0.5 ? "long" : "short"; // momentum: hướng do 4H/1H quyết định
        if (sig.why[0] && (!o.only || o.only === side)) {
          // Gộp lý do giống nhau: thay giá trị đo được bằng "…", giữ ngưỡng (sau dấu < >) và tên khung (1D/4H/1H/15M).
          const r = sig.why[0], cut = r.search(/[<>]/), num = /(?<![A-Za-z\d.])-?\d+(?:\.\d+)?(?![DHM\d.])/g;
          const w = cut < 0 ? r.replace(num, "…") : r.slice(0, cut).replace(num, "…") + r.slice(cut);
          why[w] = (why[w] || 0) + 1;
        }
        continue;
      }
      if (o.only && sig.side !== o.only) continue;
      const out = outcome(c5, i, sig, o.tp1R);
      if (!out) continue;
      const riskPx = Math.abs(sig.c - sig.plan.sl);
      if (riskPx > 0 && o.feeRate) out.r -= (o.feeRate * sig.c) / riskPx; // phí tính theo R
      trades.push({ t: sig.t, side: sig.side, setup: sig.setup, ...out });
      busyUntil = i + out.bars;
    }
    const n = trades.length, wins = trades.filter((x) => x.r > 0).length;
    let eq = 0, peak = 0, dd = 0;
    for (const x of trades) { eq += x.r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
    const total = trades.reduce((s, x) => s + x.r, 0);
    const topWhy = Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 5);
    return { n, wins, winRate: n ? wins / n : 0, avgR: n ? total / n : 0, totalR: total, maxDD: dd, trades, topWhy,
      from: c5[100] && c5[100].t, to: c5[c5.length - 1] && c5[c5.length - 1].t };
  }

  const api = { DEFAULTS, trendDir, touchLowerHTF, prepare, evaluate, evaluateMomentum, touch15, outcome, backtest, replay, sessionBlock, bandWalk, atrArr, emaArr, rsiArr, bbArr };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.SolphaSignals = api;
})(this);
