// Coupang Seller Guard core logic ported from Cloudflare Worker (x402 payment excluded).
// Policy verified 2026-12-17 against Coupang Developer Center notice (effective 2026-12-14).

const POLICY = {
  effective_date: "2026-12-14",
  source: "Coupang Developer Center notice: Change in Listing Product Quantity Limit Policy",
  weekly_new_option_limit_default: 1000,
  weekly_note: "Adjusted by last-90-day sales history and conversion rate.",
  cumulative_tiers: [
    { min_gmv_90d_krw: 60000000, min_sales_90d: 1000, limit: 500000 },
    { min_gmv_90d_krw: 20000000, min_sales_90d: 400, limit: 200000 },
    { min_gmv_90d_krw: 10000000, min_sales_90d: 200, limit: 100000 },
    { min_gmv_90d_krw: 5000000, min_sales_90d: 100, limit: 50000 },
    { min_gmv_90d_krw: 0, min_sales_90d: 0, limit: 10000 },
  ],
  counted_statuses: ["판매중", "판매중지", "승인대기", "품절"],
  counting_unit: "option ID (VI); a product with 3 colors x 4 sizes counts as 12",
  grace_period_days: 30,
  deletion_rule:
    "After the 30-day grace period, items with no sales in the last 13 months may be deleted up to the excess quantity, oldest modification date first.",
  review_cycle: "Limits are recalculated in the first week of every month from the last 90 days.",
  thumbnail_rule: {
    effective: "2026-11-19 (enforcement strengthened)",
    rule: "No text, logos, or promotional copy on the representative (thumbnail) image.",
    note: "Verify current WING notice before relying on this date; enforcement details change.",
  },
};

const HEADER_MAP = {
  product_id: ["product_id", "등록상품ID", "업체상품코드", "상품ID", "노출상품ID", "등록 상품 ID"],
  name: ["name", "등록상품명", "상품명", "노출상품명"],
  status: ["status", "판매상태", "상품상태", "승인상태"],
  options_count: ["options_count", "옵션수", "옵션 개수", "등록옵션수", "옵션 수"],
  last_sold_date: ["last_sold_date", "마지막판매일", "최근판매일", "최종판매일"],
  registered_date: ["registered_date", "등록일", "최초등록일", "상품등록일"],
  modified_date: ["modified_date", "최종수정일", "수정일"],
  sales_90d: ["sales_90d", "90일판매수량", "최근90일판매량", "90일 판매수량"],
  revenue_90d: ["revenue_90d", "90일매출", "최근90일매출", "90일 매출"],
  has_text_on_thumb: ["has_text_on_thumb", "대표이미지문구여부", "대표이미지 문구 여부"],
};
const REVERSE = {};
for (const [field, aliases] of Object.entries(HEADER_MAP))
  for (const a of aliases) REVERSE[a.trim().toLowerCase()] = field;

const ZOMBIE = new Set(["품절", "판매중지", "일시품절", "판매 중지", "paused", "out_of_stock", "out of stock"]);
const PROMO_WORDS = ["최저가", "무료배송", "1위", "할인", "특가", "세일", "sale", "best", "인기", "추천", "품절임박", "한정"];
const ACTION = {
  critical: "즉시 삭제 권장 (자동삭제 대상)",
  zombie: "미판매 품절/중지 정리",
  heavy: "미판매 옵션 축소/통합",
  ok: "정상 유지",
};

// ---------- helpers ----------
function num(v, dflt = 0) {
  if (v === null || v === undefined || v === "") return dflt;
  if (typeof v === "number") return v;
  const s = String(v).replace(/,/g, "").replace(/[^0-9.\-]/g, "");
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : dflt;
}
function bool(v) {
  if (typeof v === "boolean") return v;
  return ["true", "1", "y", "yes", "예", "있음", "o"].includes(String(v ?? "").trim().toLowerCase());
}
function parseDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[-./]?(\d{1,2})[-./]?(\d{1,2})/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, mo, d };
}
function iso(d) {
  return d ? `${d.y}-${String(d.mo).padStart(2, "0")}-${String(d.d).padStart(2, "0")}` : null;
}
function cmpDate(a, b) { return a.y - b.y || a.mo - b.mo || a.d - b.d; }
function minusMonths(d, months) {
  let y = d.y, mo = d.mo - months;
  while (mo <= 0) { mo += 12; y -= 1; }
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { y, mo, d: Math.min(d.d, last) };
}
function todayKST() {
  const t = new Date(Date.now() + 9 * 3600 * 1000);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
function round2(x) { return Math.round(x * 100) / 100; }

function normalizeProduct(raw) {
  const p = {};
  for (const [k, v] of Object.entries(raw || {})) {
    const field = REVERSE[String(k).trim().toLowerCase()] || String(k).trim();
    if (!(field in p) || p[field] === null || p[field] === "") p[field] = v;
  }
  const oc = Math.trunc(num(p.options_count, 0));
  return {
    product_id: String(p.product_id ?? "").trim(),
    name: String(p.name ?? "").trim(),
    status: String(p.status ?? "").trim(),
    options_count: oc || null,
    last_sold_date: parseDate(p.last_sold_date),
    registered_date: parseDate(p.registered_date),
    modified_date: parseDate(p.modified_date),
    sales_90d: Math.trunc(num(p.sales_90d, 0)),
    revenue_90d: Math.trunc(num(p.revenue_90d, 0)),
    has_text_on_thumb: bool(p.has_text_on_thumb),
  };
}

// Minimal CSV parser: quotes, escaped quotes, delimiter sniff (comma/tab/semicolon).
function parseCSV(text) {
  const firstLine = text.slice(0, 4096).split(/\r?\n/)[0] || "";
  const delim = ["\t", ";", ","].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = [];
  let row = [], cell = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim());
  return rows.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, i) => { o[h] = r[i] ?? ""; });
    return o;
  });
}

function decodeCSVBytes(bytes) {
  // Try UTF-8 (strict); fall back to EUC-KR/CP949 via TextDecoder.
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("euc-kr").decode(bytes);
  }
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}

function extractProducts(payload) {
  let rows;
  if (Array.isArray(payload.products)) rows = payload.products;
  else if (payload.csv_base64) rows = parseCSV(decodeCSVBytes(base64ToBytes(payload.csv_base64)));
  else if (payload.csv_text) rows = parseCSV(String(payload.csv_text));
  else throw new Error("Provide one of: products (array), csv_text, csv_base64");
  let products = rows.filter((r) => r && typeof r === "object").map(normalizeProduct);

  // Option-row exports: no options_count column, one row per option.
  if (products.length && products.every((p) => p.options_count === null)) {
    const grouped = new Map();
    for (const p of products) {
      const key = p.product_id || `row-${grouped.size}`;
      if (grouped.has(key)) {
        const g = grouped.get(key);
        g.options_count += 1;
        g.sales_90d = Math.max(g.sales_90d, p.sales_90d);
        g.has_text_on_thumb = g.has_text_on_thumb || p.has_text_on_thumb;
        if (p.last_sold_date && (!g.last_sold_date || cmpDate(p.last_sold_date, g.last_sold_date) > 0))
          g.last_sold_date = p.last_sold_date;
      } else {
        grouped.set(key, { ...p, options_count: 1 });
      }
    }
    products = [...grouped.values()];
  }
  for (const p of products) if (!p.options_count) p.options_count = 1;
  return products;
}

function tierLimit(payload) {
  if (payload.tier_limit) return Math.trunc(num(payload.tier_limit));
  const gmv = num(payload.gmv_90d_krw ?? payload.revenue_90d_total);
  const sales = num(payload.sales_90d_total);
  for (const tier of POLICY.cumulative_tiers) {
    if (gmv >= tier.min_gmv_90d_krw || sales >= tier.min_sales_90d) {
      if (tier.limit === 10000 && (gmv || sales)) return 10000;
      if (tier.limit !== 10000) return tier.limit;
    }
  }
  return 10000;
}

function classify(p, reference) {
  const cutoff = minusMonths(reference, 13);
  const reasons = [];
  let critical = false;
  if (p.last_sold_date && cmpDate(p.last_sold_date, cutoff) <= 0) {
    critical = true;
    reasons.push(`마지막 판매일 ${iso(p.last_sold_date)} — 13개월 이상 미판매 (자동삭제 대상)`);
  } else if (!p.last_sold_date && p.registered_date && cmpDate(p.registered_date, cutoff) <= 0) {
    critical = true;
    reasons.push(`판매 기록 없음 + 등록일 ${iso(p.registered_date)} — 13개월 경과 (자동삭제 대상)`);
  }
  if (p.has_text_on_thumb) reasons.push("대표이미지 문구/로고 단속 위험");
  if (critical) return ["critical", reasons];
  if (ZOMBIE.has(p.status.trim().toLowerCase()) || ZOMBIE.has(p.status.trim())) {
    reasons.push(`상태 '${p.status}' — 한도에 포함되는 좀비 옵션`);
    return ["zombie", reasons];
  }
  if (p.options_count >= 20 && p.sales_90d === 0) {
    reasons.push(`옵션 ${p.options_count}개 + 최근 90일 판매 0 — 옵션 축소/통합 권장`);
    return ["heavy", reasons];
  }
  return ["ok", reasons];
}

function audit(payload) {
  const reference = parseDate(payload.reference_date) || todayKST();
  const products = extractProducts(payload);
  const limit = tierLimit(payload);
  const counts = { critical: 0, zombie: 0, heavy: 0, ok: 0 };
  const optionsByClass = { critical: 0, zombie: 0, heavy: 0, ok: 0 };
  let totalOptions = 0;
  const items = products.map((p) => {
    const [cls, reasons] = classify(p, reference);
    counts[cls] += 1;
    optionsByClass[cls] += p.options_count;
    totalOptions += p.options_count;
    return {
      product_id: p.product_id, name: p.name, status: p.status,
      options_count: p.options_count,
      last_sold_date: iso(p.last_sold_date),
      sales_90d: p.sales_90d, has_text_on_thumb: p.has_text_on_thumb,
      class: cls, action: ACTION[cls], reasons,
    };
  });
  const order = { critical: 0, zombie: 1, heavy: 2, ok: 3 };
  items.sort((a, b) => order[a.class] - order[b.class] || b.options_count - a.options_count);
  const cleanupOptions = optionsByClass.critical + optionsByClass.zombie;
  const overBy = Math.max(0, totalOptions - limit);
  return {
    reference_date: iso(reference),
    tier_limit: limit,
    weekly_new_option_limit_default: POLICY.weekly_new_option_limit_default,
    total_products: products.length,
    total_options: totalOptions,
    usage_pct: limit ? round2((totalOptions / limit) * 100) : null,
    over_by_options: overBy,
    at_risk: overBy > 0,
    counts,
    options_by_class: optionsByClass,
    cleanup_candidate_options: cleanupOptions,
    projected_options_after_cleanup: totalOptions - cleanupOptions,
    projected_usage_pct_after_cleanup: limit ? round2(((totalOptions - cleanupOptions) / limit) * 100) : null,
    thumbnail_risk_products: items.filter((i) => i.has_text_on_thumb).length,
    items,
    policy_effective_date: POLICY.effective_date,
  };
}

function complianceCheck(payload) {
  const rawItems = payload.products || (payload.product ? [payload.product] : [payload]);
  const results = rawItems.map((raw) => {
    const p = normalizeProduct(raw && typeof raw === "object" ? raw : {});
    let score = 0;
    const issues = [];
    if (p.has_text_on_thumb) {
      score += 50;
      issues.push({ severity: "critical", issue: "대표이미지에 문구/로고 있음", fix: "글자·로고 없는 순백 배경 대표이미지로 교체" });
    }
    const name = p.name;
    if (!name) {
      score += 20;
      issues.push({ severity: "warning", issue: "상품명 없음", fix: "브랜드+상품명+핵심 스펙 순으로 작성" });
    }
    const hits = PROMO_WORDS.filter((w) => name.toLowerCase().includes(w.toLowerCase()));
    if (hits.length) {
      score += Math.min(30, 10 * hits.length);
      issues.push({ severity: "warning", issue: `상품명에 홍보성 표현: ${hits.join(", ")}`, fix: "홍보 문구 제거, 검색 키워드는 속성/태그로 이동" });
    }
    if (name.length > 100) {
      score += 10;
      issues.push({ severity: "info", issue: `상품명 ${name.length}자 — 과도하게 김`, fix: "핵심 키워드 중심으로 100자 이내로 축약" });
    }
    if ((p.options_count || 1) >= 50) {
      score += 15;
      issues.push({ severity: "warning", issue: `옵션 ${p.options_count}개 — 누적 한도 소모 큼`, fix: "미판매 옵션 통합/삭제 검토" });
    }
    if (ZOMBIE.has(p.status.trim())) {
      score += 10;
      issues.push({ severity: "info", issue: `상태 '${p.status}'도 누적 한도에 포함됨`, fix: "재판매 계획 없으면 삭제" });
    }
    score = Math.min(score, 100);
    const level = score >= 50 ? "high" : score >= 20 ? "medium" : "low";
    return { product_id: p.product_id, name, risk_score: score, risk_level: level, issues };
  });
  return { checked: results.length, results, policy_effective_date: POLICY.effective_date };
}

function cleanupRows(payload) {
  const classes = payload.classes || ["critical", "zombie"];
  const items = Array.isArray(payload.items) ? payload.items : audit(payload).items;
  return items.filter((i) => classes.includes(i.class));
}

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function rowsToCSV(rows) {
  const lines = [["등록상품ID", "등록상품명", "판매상태", "옵션수", "마지막판매일", "분류", "조치", "사유"].join(",")];
  for (const r of rows)
    lines.push([r.product_id, r.name, r.status, r.options_count, r.last_sold_date || "", r.class, r.action, (r.reasons || []).join("; ")]
      .map(csvEscape).join(","));
  // UTF-8 BOM so Excel/WING opens Korean correctly
  return new TextEncoder().encode("\uFEFF" + lines.join("\r\n") + "\r\n");
}


export { POLICY, audit, complianceCheck, cleanupRows, rowsToCSV, bytesToBase64 };
