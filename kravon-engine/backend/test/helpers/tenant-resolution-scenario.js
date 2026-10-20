/**
 * Runs the real request middleware (api/middleware/tenant.js resolveRestaurant,
 * api/middleware/feature.js requireFeature) for every given slug and prints a
 * JSON transcript. v29 adds an index on tenant.locations — this proves tenant
 * resolution and the inventory feature gate are unaffected.
 *
 * Usage: node test/helpers/tenant-resolution-scenario.js <slug> [<slug> …]
 */

'use strict';

const { resolveRestaurant } = require('../../api/middleware/tenant');
const { requireFeature } = require('../../api/middleware/feature');

function invoke(mw, req) {
  return new Promise(resolve => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    Promise.resolve(mw(req, res, err => resolve({ next: true, error: err ? err.message : null }))).catch(e => resolve({ threw: e.message }));
  });
}

(async () => {
  const transcript = [];
  for (const slug of process.argv.slice(2)) {
    const req = { params: { slug }, headers: { host: 'localhost' }, query: {} };
    const resolved = await invoke(resolveRestaurant, req);
    const gate = req.tenant ? await invoke(requireFeature('has_inventory'), req) : null;
    transcript.push({ slug, resolved, tenant: req.tenant || null, inventory_gate: gate });
  }
  process.stdout.write('\n@@TRANSCRIPT@@' + JSON.stringify(transcript) + '@@END@@\n', () => process.exit(0));
})().catch(err => { console.error(err); process.exit(1); });
