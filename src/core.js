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

// ---------- preflight-check (등록 전 사전검수 팩) ----------
// Deterministic pre-registration checks for a single Coupang listing:
// brand/GTIN/model presence, category certification checklist, name and
// search-keyword limits, forbidden/exaggerated expressions, suspected
// third-party trademark use, and required purchase options.
// Data lists drafted by the DeepSeek worker, reviewed and trimmed here
// (e.g. dropped food keyword "차" which false-positives on 유모차, and
// "마스크" which collides with cosmetics 마스크팩).
const FORBIDDEN_PATTERNS = [
  { label: "플랫폼명 무단 표기(쿠팡)", pattern: /쿠\s*팡|coupang/i },
  { label: "로켓배송 표기", pattern: /로켓\s*배송|로켓\s*프레시|로켓\s*설치|로켓\s*와우|로켓\s*직구/i },
  { label: "전화번호", pattern: /(?<!\d)(?:0(?:10|11|16|17|18|19|2|[3-6]\d|70)[-\s.]?\d{3,4}[-\s.]?\d{4}|1[5-8]\d{2}[-\s.]?\d{4})(?!\d)/ },
  { label: "URL/도메인", pattern: /(?:https?:\/\/|www\.)[^\s]+|[\w-]+\.(?:com|co\.kr|net|kr|shop|store|xyz|io|me)(?:\/[^\s]*)?/i },
  { label: "카카오톡/카톡/오픈채팅 유도", pattern: /카\s*카\s*오\s*톡|카톡|오픈\s*채팅|kakaotalk/i },
  { label: "현금결제/계좌이체/직거래 유도", pattern: /현금\s*결제|계좌\s*이체|무통장\s*입금|직거래|현금\s*거래|계좌\s*입금/i },
  { label: "이메일 주소", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
];
const CLAIM_WORDS = [
  "치료", "완치", "항암", "특효", "만병통치", "아토피", "탈모", "여드름",
  "다이어트 효과", "살빠지는", "살 빠지는", "키크는", "키 크는", "키 성장",
  "부작용 없음", "부작용없음", "의사 추천", "병원 추천", "약사 추천",
  "100% 효과", "확실한 효과", "혈당 조절", "지방 연소", "체중 감량",
  "질병 예방", "통증 완화", "염증 제거", "피부 재생", "주름 제거",
  "기미 제거", "발모", "면역력 증강", "면역 강화", "노화 방지",
  "디톡스", "즉효", "시력 회복", "청력 개선",
];
const KNOWN_BRANDS = [
  "나이키", "아디다스", "뉴발란스", "언더아머", "푸마", "아식스", "컨버스", "반스", "크록스",
  "샤넬", "구찌", "루이비통", "에르메스", "프라다", "버버리", "디올", "코치",
  "애플", "삼성", "LG전자", "다이슨", "소니", "캐논", "샤오미", "필립스",
  "닌텐도", "레고", "디즈니", "마블", "포켓몬", "스타벅스", "이케아", "무신사",
  "노스페이스", "파타고니아", "무인양품", "자라", "유니클로",
  "Nike", "Adidas", "Chanel", "Gucci", "LEGO", "Disney", "JBL",
];
const CERT_RULES = [
  { keywords: ["전기", "전자", "가전", "충전", "배터리", "조명", "선풍기", "히터", "어댑터", "케이블", "멀티탭", "전동", "led"],
    cert: "kc", label: "KC 인증",
    fix: "KC 안전인증/전자파적합등록을 취득하고 인증번호를 상품정보에 등록" },
  { keywords: ["어린이", "유아", "아동", "완구", "장난감", "키즈", "유모차", "카시트", "젖병"],
    cert: "children_kc", label: "어린이제품 안전확인(KC)",
    fix: "어린이제품 안전 특별법에 따라 안전확인 신고/공급자적합성확인을 마치고 KC 마크 표시" },
  { keywords: ["식품", "음료", "간식", "과자", "소스", "김치", "라면", "커피"],
    cert: "food", label: "식품 관련 신고/등록",
    fix: "식품제조가공업 등록/품목제조보고 또는 수입식품 신고를 완료하고 보고번호 등록" },
  { keywords: ["건강기능식품", "영양제", "비타민", "유산균", "프로바이오틱스", "오메가3", "콜라겐", "홍삼", "루테인"],
    cert: "health_food", label: "건강기능식품 신고",
    fix: "건강기능식품 품목제조신고/기능성 원료 인정을 확인하고 신고번호 등록" },
  { keywords: ["화장품", "스킨케어", "메이크업", "선크림", "샴푸", "로션", "세럼", "토너", "클렌저", "마스크팩", "립스틱", "파운데이션"],
    cert: "cosmetics", label: "화장품 책임판매업/기능성 심사",
    fix: "화장품책임판매업 등록 여부를 확인하고, 기능성 화장품이면 식약처 심사 결과 등록" },
  { keywords: ["의료기기", "체온계", "혈압계", "혈당계", "안마", "청진기", "임신테스트기"],
    cert: "medical_device", label: "의료기기 허가·신고",
    fix: "식약처 의료기기 품목허가/신고를 받고 허가번호 등록" },
  { keywords: ["의약외품", "보건용마스크", "kf94", "kf80", "손소독제", "소독제", "치약", "방충제"],
    cert: "quasi_drug", label: "의약외품 허가",
    fix: "식약처 의약외품 품목허가를 받고 허가번호 등록" },
  { keywords: ["병행수입", "해외직구"],
    cert: "import_declaration", label: "수입신고필증",
    fix: "관세청 수입신고필증을 발급받아 등록 (병행수입 증명)" },
];
const CERT_ALIASES = {
  "kc": "kc", "kc인증": "kc", "kc마크": "kc", "전기용품안전인증": "kc",
  "안전인증": "kc", "전자파적합등록": "kc", "전자파인증": "kc",
  "children_kc": "children_kc", "어린이kc": "children_kc", "어린이제품kc": "children_kc",
  "어린이제품안전인증": "children_kc", "어린이제품안전확인": "children_kc", "어린이제품": "children_kc",
  "food": "food", "식품": "food", "식품위생": "food", "식품제조가공업": "food", "수입식품신고": "food",
  "health_food": "health_food", "건강기능식품": "health_food", "건기식": "health_food",
  "cosmetics": "cosmetics", "화장품": "cosmetics", "화장품책임판매업": "cosmetics", "기능성화장품": "cosmetics",
  "medical_device": "medical_device", "의료기기": "medical_device", "의료기기허가": "medical_device",
  "quasi_drug": "quasi_drug", "의약외품": "quasi_drug", "의약외품허가": "quasi_drug",
  "import_declaration": "import_declaration", "수입신고": "import_declaration",
  "수입신고필증": "import_declaration", "수입통관": "import_declaration",
};

function pfStr(v) { return String(v ?? "").trim(); }
function pfNorm(v) { return pfStr(v).replace(/\s+/g, "").toLowerCase(); }
function pfCheck(id, label, status, detail, fix) {
  return { id, label, status, detail, fix: status === "pass" ? null : (fix || null) };
}
function gtinValid(raw) {
  const digits = pfStr(raw).replace(/[\s-]/g, "");
  if (!/^\d+$/.test(digits) || ![8, 12, 13, 14].includes(digits.length)) return false;
  let sum = 0;
  for (let i = digits.length - 2, pos = 0; i >= 0; i--, pos++)
    sum += Number(digits[i]) * (pos % 2 === 0 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}
function pfKeywords(raw) {
  if (Array.isArray(raw)) return raw.map(pfStr).filter(Boolean);
  if (typeof raw === "string") return raw.split(/[,;\n\r]+/).map(pfStr).filter(Boolean);
  return [];
}
function pfOptions(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray(raw.purchase_options)) return raw.purchase_options;
  return [];
}
function pfHeldCerts(raw) {
  const held = new Set();
  const add = (v) => {
    const code = CERT_ALIASES[pfNorm(v)];
    if (code) held.add(code);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") add(item);
      else if (item && typeof item === "object") add(item.type || item.name || "");
    }
  } else if (raw && typeof raw === "object") {
    for (const k of Object.keys(raw)) if (raw[k]) add(k);
  }
  if (held.has("children_kc")) held.add("kc"); // 어린이 KC도 KC의 일종
  return held;
}
function pfRequiredCerts(category, isParallel) {
  const cat = category.toLowerCase();
  const reqs = CERT_RULES.filter((r) => r.keywords.some((k) => cat.includes(k)));
  // 건강기능식품은 식품 신고로 갈음하지 않음: 건기식 요건이 있으면 식품 요건은 제외
  const filtered = reqs.some((r) => r.cert === "health_food")
    ? reqs.filter((r) => r.cert !== "food") : reqs;
  if (isParallel && !filtered.some((r) => r.cert === "import_declaration"))
    filtered.push(CERT_RULES.find((r) => r.cert === "import_declaration"));
  return filtered;
}

function preflightOne(p) {
  const name = pfStr(p.name ?? p.product_name);
  const category = pfStr(p.category);
  const brand = pfStr(p.brand);
  const gtin = pfStr(p.gtin ?? p.barcode);
  const model = pfStr(p.model_number ?? p.model);
  const keywords = pfKeywords(p.search_keywords ?? p.search_terms);
  const options = pfOptions(p.options);
  const held = pfHeldCerts(p.certifications);
  const isParallel = p.is_parallel_import === true ||
    /parallel|병행/.test(pfStr(p.import_type).toLowerCase());
  const scanText = [name, keywords.join(" "), pfStr(p.description)].join("\n");
  const checks = [];

  checks.push(brand
    ? pfCheck("brand", "브랜드", "pass", `브랜드 '${brand}' 입력됨`)
    : pfCheck("brand", "브랜드", "warn", "브랜드 누락 — 노출 제한/등록 반려 가능",
        "브랜드를 입력하거나 브랜드 없음 상품이면 그 사유를 확인"));

  if (!gtin && !model) {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "fail",
      "GTIN(바코드)과 모델번호가 모두 없음 — 등록 실패/노출 제한 가능",
      "GTIN 또는 모델번호 중 최소 하나 입력"));
  } else if (gtin && !gtinValid(gtin)) {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "fail",
      `GTIN '${gtin}' 형식/체크디지트 오류 (8/12/13/14자리 숫자)`,
      "바코드 숫자와 체크디지트 재확인"));
  } else if (!gtin || !model) {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "warn",
      `${!gtin ? "GTIN" : "모델번호"} 누락 — 둘 다 있으면 카탈로그 매칭에 유리`,
      "GTIN과 모델번호 모두 입력 권장"));
  } else {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "pass", "GTIN 형식 정상, 모델번호 입력됨"));
  }

  checks.push(category
    ? pfCheck("category", "카테고리", "pass", `카테고리 '${category}'`)
    : pfCheck("category", "카테고리", "fail", "카테고리 누락 — 등록 불가",
        "상품에 맞는 카테고리 지정"));

  const required = pfRequiredCerts(category, isParallel);
  const missing = required.filter((r) => !held.has(r.cert));
  if (missing.length) {
    checks.push(pfCheck("certifications", "카테고리 필수 인증", "fail",
      `필수 인증 누락: ${missing.map((r) => r.label).join(", ")}`,
      missing.map((r) => `${r.label}: ${r.fix}`).join("; ")));
  } else if (!required.length) {
    checks.push(pfCheck("certifications", "카테고리 필수 인증", "warn",
      "카테고리 키워드로 필수 인증을 특정하지 못함 — 카테고리별 인증 요건 별도 확인 필요",
      "WING 카테고리별 필수 서류/인증 요건 확인 후 certifications에 입력"));
  } else {
    checks.push(pfCheck("certifications", "카테고리 필수 인증", "pass",
      `필수 인증 보유 확인: ${required.map((r) => r.label).join(", ")}`));
  }

  if (!name) {
    checks.push(pfCheck("product_name_length", "상품명 길이", "fail", "상품명 없음",
      "브랜드+상품명+핵심 스펙 순으로 작성"));
  } else if (name.length > 100) {
    checks.push(pfCheck("product_name_length", "상품명 길이", "fail",
      `상품명 ${name.length}자 — 100자 제한 초과`, "핵심 키워드 중심으로 100자 이내로 축약"));
  } else {
    checks.push(pfCheck("product_name_length", "상품명 길이", "pass", `상품명 ${name.length}자 (100자 이내)`));
  }

  const promoHits = PROMO_WORDS.filter((w) => name.toLowerCase().includes(w.toLowerCase()));
  checks.push(promoHits.length
    ? pfCheck("promo_words", "상품명 홍보 표현", "warn",
        `상품명에 홍보성 표현: ${promoHits.join(", ")}`,
        "홍보 문구 제거, 검색 키워드는 검색어/속성으로 이동")
    : pfCheck("promo_words", "상품명 홍보 표현", "pass", "홍보성 표현 없음"));

  const dupKw = keywords.filter((k, i) => keywords.indexOf(k) !== i);
  if (keywords.length > 20) {
    checks.push(pfCheck("search_keywords", "검색어", "fail",
      `검색어 ${keywords.length}개 — 최대 20개 초과`, "검색어를 20개 이내로 축소"));
  } else if (!keywords.length) {
    checks.push(pfCheck("search_keywords", "검색어", "warn",
      "검색어 없음 — 검색 노출 약함", "관련 검색어 최대 20개 입력"));
  } else if (dupKw.length) {
    checks.push(pfCheck("search_keywords", "검색어", "warn",
      `중복 검색어: ${[...new Set(dupKw)].join(", ")}`, "중복 검색어 제거"));
  } else {
    checks.push(pfCheck("search_keywords", "검색어", "pass", `검색어 ${keywords.length}개 (최대 20개)`));
  }

  const forbiddenHits = [];
  for (const f of FORBIDDEN_PATTERNS) {
    const m = scanText.match(f.pattern);
    if (m) forbiddenHits.push(`${f.label}: '${m[0]}'`);
  }
  checks.push(forbiddenHits.length
    ? pfCheck("forbidden_words", "금지어", "fail",
        `금지 표현 발견 — ${forbiddenHits.join("; ")}`,
        "플랫폼명/연락처/외부 유도 표현 전부 제거")
    : pfCheck("forbidden_words", "금지어", "pass", "금지 표현 없음"));

  const claimHits = CLAIM_WORDS.filter((w) => scanText.includes(w));
  checks.push(claimHits.length
    ? pfCheck("exaggerated_claims", "과장·효능·의료 표현", "warn",
        `효능/의료 표현 검수 필요: ${[...new Set(claimHits)].join(", ")} — 표시광고 규제 대상일 수 있음`,
        "효능을 단정하는 표현을 사실 기반 스펙 설명으로 교체")
    : pfCheck("exaggerated_claims", "과장·효능·의료 표현", "pass", "효능/의료 표현 없음"));

  const brandNorm = pfNorm(brand);
  const tmHits = KNOWN_BRANDS.filter((b) => {
    const inName = /^[A-Za-z]+$/.test(b)
      ? new RegExp(`(?<![A-Za-z])${b}(?![A-Za-z])`, "i").test(name)
      : name.includes(b);
    if (!inName) return false;
    const bn = pfNorm(b);
    return !(brandNorm && (brandNorm.includes(bn) || bn.includes(brandNorm)));
  });
  const tmReasons = [];
  if (tmHits.length) tmReasons.push(`타사 상표 의심: ${tmHits.join(", ")} (브랜드 필드와 불일치)`);
  if (name.includes("정품") && !brand) tmReasons.push("'정품' 표기인데 브랜드 누락");
  if (tmReasons.length) {
    const compat = name.includes("호환")
      ? " '호환' 표기는 허용될 수 있으나 상표권자 정책 확인 필요." : "";
    checks.push(pfCheck("trademark", "타사 상표", "warn", tmReasons.join("; ") + compat,
      "본인 브랜드 상품이 아니면 상표명 제거 또는 정식 유통 증빙 준비"));
  } else {
    checks.push(pfCheck("trademark", "타사 상표", "pass", "타사 상표 의심 없음"));
  }

  if (!options.length) {
    checks.push(pfCheck("purchase_options", "구매옵션", "warn",
      "구매옵션 누락 — 단일상품도 구매옵션 필요, 누락 시 등록 실패 가능",
      "구매옵션(예: 수량/단일상품 또는 색상·사이즈) 입력"));
  } else {
    const emptyOpts = options.filter((o) => !pfKeywords(o?.values).length);
    const dupVals = [];
    for (const o of options) {
      const vals = pfKeywords(o?.values);
      dupVals.push(...vals.filter((v, i) => vals.indexOf(v) !== i));
    }
    if (emptyOpts.length) {
      checks.push(pfCheck("purchase_options", "구매옵션", "fail",
        `옵션값이 빈 구매옵션: ${emptyOpts.map((o) => pfStr(o?.name) || "(이름 없음)").join(", ")}`,
        "모든 구매옵션에 옵션값 입력"));
    } else if (dupVals.length) {
      checks.push(pfCheck("purchase_options", "구매옵션", "warn",
        `중복 옵션값: ${[...new Set(dupVals)].join(", ")}`, "중복 옵션값 제거"));
    } else {
      checks.push(pfCheck("purchase_options", "구매옵션", "pass",
        `구매옵션 ${options.length}개 정상`));
    }
  }

  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) summary[c.status] += 1;
  const decision = summary.fail ? "fail" : summary.warn ? "warn" : "pass";
  return {
    decision,
    readiness_score: Math.max(0, 100 - summary.fail * 25 - summary.warn * 8),
    product_name: name,
    category,
    checks,
    summary,
    fixes: checks.filter((c) => c.status !== "pass" && c.fix).map((c) => c.fix),
    next_action: decision === "fail"
      ? "fail 항목을 수정한 뒤 다시 사전검수하고 등록하세요."
      : decision === "warn"
        ? "warn 항목을 확인하면 등록할 수 있습니다. 반려 사유가 될 수 있는 항목은 먼저 정리하세요."
        : "사전검수 통과. 등록을 진행하세요.",
  };
}

function validatePreflightInput(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new Error("JSON object body required");
  if (Array.isArray(payload.products)) {
    if (!payload.products.length || !payload.products.every((x) => x && typeof x === "object"))
      throw new Error("products must be a non-empty array of product objects");
    return;
  }
  const p = payload.product && typeof payload.product === "object" ? payload.product : payload;
  if (!pfStr(p.name ?? p.product_name))
    throw new Error("preflight-check requires product name (name or product_name), or products array");
}

function preflightCheck(payload) {
  validatePreflightInput(payload);
  if (Array.isArray(payload.products)) {
    const results = payload.products.map(preflightOne);
    return { checked: results.length, results };
  }
  const p = payload.product && typeof payload.product === "object" ? payload.product : payload;
  return preflightOne(p);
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


export { POLICY, audit, complianceCheck, preflightCheck, cleanupRows, rowsToCSV, bytesToBase64 };
