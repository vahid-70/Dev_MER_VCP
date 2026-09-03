'use strict';
// ═══════════════════════════════════════════════════════════════════════════════
// VCP COCKPIT — srv/mock-cpi.js
// Mock CPI iFlow server — simulates SAP Integration Suite responses to CAP.
//
// Purpose:
//   Receives the same JSON payload that vcp-service.js POSTs to CPI_IFLOW_URL.
//   Returns a realistic VCP pricing response so the full pipeline can be tested
//   end-to-end WITHOUT a real CPI/VCP connection.
//
// To wire to cockpit:
//   1. Start this server:  node srv/mock-cpi.js
//   2. In a second terminal start cockpit with env var set:
//      $env:CPI_IFLOW_URL="http://localhost:5005/price"; npx cds-serve
//   → vcp-service.js will POST here instead of using the internal _cpiDevStub()
//   → later replace the URL with real CPI endpoint — no other code changes.
//
// Endpoints:
//   POST /price           — main pricing endpoint (mirrors real CPI iFlow)
//   GET  /health          — liveness check
//   GET  /last-request    — inspect last payload received (debug)
// ═══════════════════════════════════════════════════════════════════════════════

const http = require('http');
const PORT = process.env.MOCK_CPI_PORT || 5005;


// ── Condition catalogue ───────────────────────────────────────────────────────
// Builds realistic VCP condition types per item.
// inactiveFlag: 'W' = active (use), 'Y' = inactive/overridden (skip)
function _buildConditions(item, docCurrency) {
  const matnr = item.productDetails?.productId || item.itemId;

  // Deterministic varied prices per material (avoids all rows looking identical)
  const hash      = matnr.split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  const listPrice = 5 + (hash % 200);        // 5 – 204
  const discPct   = -(5 + (hash % 30));      // -5% to -34%

  // ~30% of materials get a customer-specific price (ZRCU)
  const hasZRCU    = (hash % 10) < 3;
  const zrcuPrice  = hasZRCU ? +(listPrice * (1 + discPct / 100)).toFixed(2) : null;

  const conditions = [
    // ZR02: Local list price — always present, always active
    {
      conditionType:            'ZR02',
      conditionTypeDescription: 'Local Price',
      conditionRate:            listPrice,
      conditionCurrency:        docCurrency || 'USD',
      conditionUnit:            '',
      conditionTable:           'A580',
      inactiveFlag:             'W',
      scaleBasis:               'C',
      validFrom:                '2020-01-01',
      validTo:                  '9999-12-31'
    },
    // ZMPH: Global PH discount % — always present, always active
    {
      conditionType:            'ZMPH',
      conditionTypeDescription: 'Global PH Discounts',
      conditionRate:            discPct,
      conditionCurrency:        'P1',
      conditionUnit:            '',
      conditionTable:           'A815',
      inactiveFlag:             'W',
      scaleBasis:               'C',
      validFrom:                '2020-01-01',
      validTo:                  '9999-12-31'
    },
    // PBUD: Price book basis — always present, always INACTIVE (skip it)
    {
      conditionType:            'PBUD',
      conditionTypeDescription: 'Price Book - Basis',
      conditionRate:            1.000,
      conditionCurrency:        docCurrency || 'USD',
      conditionUnit:            '',
      conditionTable:           'A527',
      inactiveFlag:             'Y',
      scaleBasis:               'D',
      validFrom:                '2020-01-01',
      validTo:                  '9999-12-31'
    }
  ];

  // ZRCU: Customer-specific price — present on ~30% of materials, active
  if (hasZRCU) {
    conditions.push({
      conditionType:            'ZRCU',
      conditionTypeDescription: 'Customer Price',
      conditionRate:            zrcuPrice,
      conditionCurrency:        docCurrency || 'USD',
      conditionUnit:            '',
      conditionTable:           'A304',
      inactiveFlag:             'W',
      scaleBasis:               'C',
      validFrom:                '2024-01-01',
      validTo:                  '9999-12-31'
    });
  }

  return conditions;
}



// Store last received payload for /last-request debug endpoint
let _lastRequest = null;

// ── Build full pricing response ───────────────────────────────────────────────
function _buildPricingResponse(payload) {
  const items       = payload.items       || [];
  const docCurrency = payload.docCurrency || 'USD';

  const pricedItems = items.map(item => {
    const conditions = _buildConditions(item, docCurrency);

    const zr02 = conditions.find(c => c.conditionType === 'ZR02' && c.inactiveFlag === 'W');
    const zmph = conditions.find(c => c.conditionType === 'ZMPH' && c.inactiveFlag === 'W');
    const zrcu = conditions.find(c => c.conditionType === 'ZRCU' && c.inactiveFlag === 'W');

    const listPrice  = zr02 ? zr02.conditionRate : 10.00;
    const discPct    = zmph ? zmph.conditionRate  : 0;
    const discounted = +(listPrice * (1 + discPct / 100)).toFixed(2);
    const netPrice   = zrcu ? zrcu.conditionRate  : discounted;

    return {
      itemId:            item.itemId,
      externalId:        item.externalId || null,
      matnr:             item.productDetails?.productId || item.itemId,
      calculationStatus: 'Successful',
      netPrice,
      netValue:          netPrice,
      netPriceCurrency:  docCurrency,
      conditions
    };
  });

  return {
    packageStatus: {
      status:       'Completed',
      successItems: pricedItems.filter(i => i.calculationStatus === 'Successful').length,
      errorItems:   pricedItems.filter(i => i.calculationStatus !== 'Successful').length,
      processedAt:  new Date().toISOString(),
      cpiMessageId: `MOCK-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`
    },
    pricedItems
  };
}


// ── HTTP request handler ──────────────────────────────────────────────────────
function handler(req, res) {
  const url    = req.url.split('?')[0];
  const method = req.method.toUpperCase();

  // GET /health
  if (method === 'GET' && url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      status:  'UP',
      service: 'mock-cpi',
      port:    PORT,
      tip:     `Set CPI_IFLOW_URL=http://localhost:${PORT}/price in cockpit terminal`
    }));
  }

  // GET /last-request — inspect the last payload CAP sent
  if (method === 'GET' && url === '/last-request') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(
      _lastRequest || { message: 'No request received yet' }, null, 2
    ));
  }

  // POST /price — main CPI pricing endpoint
  if (method === 'POST' && url === '/price') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload   = JSON.parse(body);
        _lastRequest    = payload;
        const itemCount = payload.items?.length || 0;

        console.log(`[MOCK-CPI] ► POST /price  ${itemCount} items | salesOrg=${payload.jobMetadata?.salesOrg} | customer=${payload.jobMetadata?.customer}`);

        const response = _buildPricingResponse(payload);
        console.log(`[MOCK-CPI] ◄ ${response.packageStatus.successItems} priced OK  ${response.packageStatus.errorItems} errors`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(response));

      } catch (err) {
        console.error('[MOCK-CPI] ✗ Parse error:', err.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload', details: err.message }));
      }
    });
    return;
  }

  // 404
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    error:     `Unknown endpoint: ${method} ${url}`,
    available: ['POST /price', 'GET /health', 'GET /last-request']
  }));
}


// ── Start server ──────────────────────────────────────────────────────────────
const server = http.createServer(handler);

server.listen(PORT, () => {
  console.log('');
  console.log('╔══════════════════════════════════════════════════════╗');
  console.log(`║  Mock CPI listening on  http://localhost:${PORT}       ║`);
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log('║  POST /price          ← pricing endpoint             ║');
  console.log('║  GET  /health         ← liveness check               ║');
  console.log('║  GET  /last-request   ← inspect last payload         ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log('║  Wire to cockpit — run in cockpit terminal:          ║');
  console.log(`║  $env:CPI_IFLOW_URL="http://localhost:${PORT}/price"  ║`);
  console.log('║  npx cds-serve                                       ║');
  console.log('╚══════════════════════════════════════════════════════╝');
  console.log('');
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE')
    console.error(`[MOCK-CPI] ✗ Port ${PORT} in use. Set MOCK_CPI_PORT=<other> to change.`);
  else
    console.error('[MOCK-CPI] ✗ Server error:', err.message);
  process.exit(1);
});
