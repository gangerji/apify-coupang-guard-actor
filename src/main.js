import { Actor } from 'apify';
import { POLICY, audit, complianceCheck, preflightCheck, cleanupRows, rowsToCSV, bytesToBase64 } from './core.js';

// Pay-per-event: charge ONLY after a successful result has been stored.
// Input errors and any thrown failure (4xx/5xx equivalent) exit before
// this point, so Actor.charge() is never called for them.
// The `policy` mode is free and is never charged.
// Event names must match the pricing events defined in Apify Console
// (Publication > Monetization > Pay per event).
const CHARGE_EVENTS = {
    audit: 'audit',
    'cleanup-export': 'cleanup-export',
    'compliance-check': 'compliance-check',
    'preflight-check': 'preflight-check',
};

async function chargeOnSuccess(mode) {
    const eventName = CHARGE_EVENTS[mode];
    if (!eventName) return; // free mode (policy): never charge
    const pricing = Actor.getChargingManager?.().getPricingInfo?.();
    if (pricing && !pricing.isPayPerEvent) {
        console.log(`Skipping charge for ${eventName}: pay-per-event pricing is not active.`);
        return;
    }
    const { eventChargeLimitReached } = await Actor.charge({ eventName, count: 1 });
    if (eventChargeLimitReached) {
        console.log(`Charge limit reached for ${eventName}.`);
    }
}

await Actor.init();

try {
    const input = (await Actor.getInput()) ?? {};
    const mode = input.mode ?? 'audit';

    let result;
    if (mode === 'policy') {
        result = POLICY;
    } else if (mode === 'audit') {
        result = audit(input);
    } else if (mode === 'cleanup-export') {
        const rows = cleanupRows(input);
        const csv = rowsToCSV(rows);
        await Actor.setValue('wing_cleanup.csv', Buffer.from(csv), { contentType: 'text/csv; charset=utf-8' });
        result = {
            filename: 'wing_cleanup.csv',
            content_type: 'text/csv; charset=utf-8',
            rows: rows.length,
            content_base64: bytesToBase64(csv),
            note: 'Also saved to the key-value store as wing_cleanup.csv',
        };
    } else if (mode === 'compliance-check') {
        result = complianceCheck(input);
    } else if (mode === 'preflight-check') {
        // Throws on invalid input before any storage/charge below.
        result = preflightCheck(input);
    } else {
        throw new Error(`unknown mode: ${mode} (expected audit, cleanup-export, compliance-check, preflight-check, or policy)`);
    }

    // Store the result first, then charge: a crash before this point
    // must never bill the user.
    await Actor.pushData({ mode, ...result });
    await Actor.setValue('OUTPUT', { mode, ...result });
    await chargeOnSuccess(mode);
    console.log(`Coupang Seller Guard ${mode} done.`);
} catch (error) {
    // No charge on failure: rethrow so the run is marked failed.
    console.error(`Coupang Seller Guard run failed (not charged): ${error.message}`);
    throw error;
}

await Actor.exit();
