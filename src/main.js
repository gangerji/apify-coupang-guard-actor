import { Actor } from 'apify';
import { POLICY, audit, complianceCheck, cleanupRows, rowsToCSV, bytesToBase64 } from './core.js';

await Actor.init();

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
} else {
    throw new Error(`unknown mode: ${mode} (expected audit, cleanup-export, compliance-check, or policy)`);
}

await Actor.pushData({ mode, ...result });
await Actor.setValue('OUTPUT', { mode, ...result });
console.log(`Coupang Seller Guard ${mode} done.`);

await Actor.exit();
