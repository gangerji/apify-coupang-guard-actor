# Coupang Seller Guard — Catalog Audit for the Listing-Limit Policy

쿠팡 등록상품 수량 제한 정책(2026-12-14 시행)에 맞춰 셀러 카탈로그를 진단합니다.
누적 옵션 한도(티어별 10,000~500,000), 주간 신규 옵션 1,000개, 13개월 미판매
자동삭제, 품절/판매중지 좀비 옵션까지 한 번에 점검합니다.

Audits a Coupang (Korea) seller catalog against the 2026-12-14 listing-quantity
limit policy.

## Modes

### `audit`
Input (products array, or `csv_text` / `csv_base64` WING export, CP949 or UTF-8):
```json
{ "mode": "audit", "tier_limit": 10000, "reference_date": "2026-12-17",
  "products": [{ "product_id": "1001", "name": "샘플 상품", "status": "판매중",
    "options_count": 12, "last_sold_date": "2025-01-01", "sales_90d": 0,
    "has_text_on_thumb": false }] }
```
Korean WING header names (등록상품ID, 판매상태, 옵션수, ...) are accepted, and
option-row exports (one row per option, no options_count) are grouped automatically.

Returns total options, limit usage %, over-by count, per-class counts
(`critical` 13개월 미판매 자동삭제 대상 / `zombie` 품절·중지 / `heavy` 미판매 다옵션 /
`ok`), cleanup candidate options, projected usage after cleanup, and items sorted
by urgency with Korean action guidance.

### `cleanup-export`
Same input as `audit`, plus optional `"classes": ["critical", "zombie"]`.
Produces a WING bulk-cleanup CSV (UTF-8 BOM): saved to the key-value store as
`wing_cleanup.csv` and returned base64-encoded in the output.

### `compliance-check`
Input: `{ "mode": "compliance-check", "product": { "name": "...", "options_count": 12, "has_text_on_thumb": false, "status": "판매중" } }`
(or `products` for many). Returns a 0–100 risk score, level, issues, and fixes —
including the representative-image text/logo enforcement rule.

### `preflight-check` (등록 전 사전검수)
등록 전에 상품 1개(또는 `products` 배치)를 사전검수합니다.
Input: `{ "mode": "preflight-check", "product": { "name": "한일전기 무선 선풍기 BLDC 저소음 탁상용", "category": "가전디지털>계절가전>선풍기", "brand": "한일전기", "gtin": "8801234567893", "model_number": "HNF-2026", "search_keywords": ["무선선풍기", "탁상용선풍기"], "options": [{ "name": "색상", "values": ["화이트", "블랙"], "required": true }], "certifications": [{ "type": "KC", "number": "R-R-HIL-HNF2026" }] } }`
(or `products: [...]` for a batch). Checks brand/GTIN (check digit)/model presence,
category-required certifications (KC, children KC, food, health food, cosmetics,
medical device, quasi-drug, parallel-import declaration), 100-char name limit,
max 20 search keywords, forbidden words, exaggerated efficacy/medical claims,
suspected third-party trademark use, and required purchase options.
Returns `decision` (`pass`/`warn`/`fail`), `readiness_score`, per-check results
with fixes, and `next_action`. A batch returns `{ checked, results }`.

### `policy`
Returns the policy rules JSON (tiers, weekly limit, deletion rule, thumbnail rule).

## Output
Results are pushed to the dataset and saved as `OUTPUT` in the key-value store.

## Notes
- Policy source: Coupang Developer Center notice "Change in Listing Product
  Quantity Limit Policy", effective 2026-12-14. Verify the current WING notice
  before relying on the thumbnail-rule date.
- Also available as an x402/MCP API for AI agents:
  https://coupang-seller-guard.carisdevil.workers.dev

## Pricing (pay per event)

Charged only on success: `Actor.charge()` is called after the result is stored. Input errors and failed runs are never charged, and the `policy` mode is always free.

Define these events in Apify Console (Publication > Monetization > Pay per event) with prices matching the event names used in code:

| Event | Trigger | Suggested price |
| --- | --- | --- |
| `audit` | Successful catalog audit result | $0.02 |
| `cleanup-export` | Successful cleanup CSV export | $0.01 |
| `compliance-check` | Successful compliance check result | $0.01 |
| `preflight-check` | Successful pre-registration preflight result | $0.02 |
