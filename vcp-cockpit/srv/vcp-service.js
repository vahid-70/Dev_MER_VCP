'use strict';
// ═══════════════════════════════════════════════════════════════════════════════
// VCP COCKPIT — srv/vcp-service.js
// Project  : Merck B2B Price File & Webshop Integration
//
//
// Mock strategy (CV & VCP not yet ready):
//   _queryCombinedCV()  →  queries SQLite Customers + Materials (switch to CV later)
//   _sendToCPI()        →  dev stub returns mock VCP conditions (switch to HTTP later)
//   Both switches: change ONE function each, no other code changes needed.
// ═══════════════════════════════════════════════════════════════════════════════

const cds = require('@sap/cds');
const fs  = require('fs');
const os  = require('os');

module.exports = cds.service.impl(async function (srv) {

  // ── Entity references ────────────────────────────────────────────────────────
  // CAP v9: cds.entities() was removed. Use cds.model.definitions directly,
  // which is always populated by the time cds.service.impl() is executed.
  const PriceListJobs     = cds.model.definitions['merck.vcp.PriceListJobs'];
  const PriceListPackages = cds.model.definitions['merck.vcp.PriceListPackages'];
  const PricingLog        = cds.model.definitions['merck.vcp.PricingLog'];
  const Customers         = cds.model.definitions['merck.vcp.Customers'];
  const Materials         = cds.model.definitions['merck.vcp.Materials'];

  // ── Startup: recover orphaned RUNNING jobs ───────────────────────────────────
  // If the CAP process restarted mid-job, those jobs are stuck in RUNNING.
  // Mark them FAILED so the UI doesn't wait indefinitely.
  cds.on('served', async () => {
    try {
      const stale = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const orphans = await SELECT.from(PriceListJobs)
        .where({ status: 'RUNNING', modifiedAt: { '<=': stale } });
      if (orphans.length) {
        console.warn(`[VCP] Recovering ${orphans.length} orphaned job(s)`);
        for (const j of orphans)
          await _updateJob(j.ID, {
            status: 'FAILED',
            errorMessage: 'Job interrupted by process restart'
          });
      }
    } catch (e) { console.error('[VCP] Orphan recovery error:', e.message); }
  });


  // ════════════════════════════════════════════════════════════════════════════
  // PUBLIC API
  // ════════════════════════════════════════════════════════════════════════════

  // ── ACTION: generatePriceList ────────────────────────────────────────────────
  // Trigger: UI / Merck integration → POST /odata/v4/VCPService/generatePriceList
  // Creates job record, fires async processing, returns jobId immediately.
  // UI polls getPriceListStatus until DONE, then calls downloadPriceList.
  srv.on('generatePriceList', async (req) => {
    const {
      salesOrg, customerNo, validDate,
      materialType, materialPricingGroup, materialGroup3,
      materialNo, shipTo, oldProductHierarchy, newProductHierarchy,
      division, deliveringPlant, materialStatus
    } = req.data;

    // Validate mandatory fields
    if (!salesOrg)   return req.reject(400, 'salesOrg is mandatory');
    if (!customerNo) return req.reject(400, 'customerNo is mandatory');
    if (!validDate)  return req.reject(400, 'validDate is mandatory');

    const jobId = cds.utils.uuid();
    await INSERT.into(PriceListJobs).entries({
      ID:            jobId,
      status:        'PENDING',
      salesOrg,
      customerNo,
      validDate,
      processedPkgs: 0
    });

    // Fire async — DO NOT await. Returns immediately to caller.
    setImmediate(() =>
      _processJob(jobId, req.data).catch(err =>
        console.error(`[VCP] Unhandled error in job ${jobId}:`, err)
      )
    );

    return { jobId, status: 'PENDING' };
  });


  // ── FUNCTION: getPriceListStatus ─────────────────────────────────────────────
  // Polling endpoint. UI calls every ~5 seconds until status = DONE or FAILED.
  // GET /odata/v4/VCPService/getPriceListStatus(jobId='<uuid>')
  srv.on('getPriceListStatus', async (req) => {
    const { jobId } = req.data;
    const job = await SELECT.one.from(PriceListJobs)
      .where({ ID: jobId })
      .columns('status', 'processedPkgs', 'totalPackages', 'totalRecords', 'errorMessage');

    if (!job) return req.reject(404, `Job ${jobId} not found`);

    const progressPct = job.totalPackages
      ? Math.round((job.processedPkgs / job.totalPackages) * 100)
      : 0;

    return {
      status:            job.status,
      processedPackages: job.processedPkgs  || 0,
      totalPackages:     job.totalPackages  || 0,
      totalRecords:      job.totalRecords   || 0,
      progressPct,
      errorMessage:      job.errorMessage   || null
    };
  });


  // ── ACTION: downloadPriceList ────────────────────────────────────────────────
  // Returns CSV content as string. Only callable after status = DONE.
  // POST /odata/v4/VCPService/downloadPriceList  body: { jobId: '...' }
  srv.on('downloadPriceList', async (req) => {
    const { jobId } = req.data;
    const job = await SELECT.one.from(PriceListJobs)
      .where({ ID: jobId })
      .columns('status', 'csvData');

    if (!job)                 return req.reject(404, `Job ${jobId} not found`);
    if (job.status !== 'DONE')
      return req.reject(409, `Job not complete yet (status: ${job.status})`);

    return { csvContent: job.csvData ? job.csvData.toString('utf8') : '' };
  });


  // ════════════════════════════════════════════════════════════════════════════
  // INTERNAL: JOB PROCESSING ENGINE
  // ════════════════════════════════════════════════════════════════════════════

  // ── _processJob ──────────────────────────────────────────────────────────────
  // Orchestrates the full B2B Price File generation pipeline:
  //   Step 1  : Query combined HANA CV (1 query for all customer+material data)
  //   Step 2  : Split into BATCH_SIZE sub-batches
  //   Steps 3-9: Per sub-batch → send to CPI → CPI calls VCP (≤100 items/call)
  //   Steps 10-12: Map conditions → calculate prices → write CSV → save to DB
  async function _processJob(jobId, params) {
    const tmpFile = os.tmpdir() + `/vcpjob_${jobId}.csv`;

    try {
      await _updateJob(jobId, { status: 'RUNNING' });
      await _log(jobId, null, 'JOB_STARTED', `Job started for salesOrg=${params.salesOrg} customer=${params.customerNo}`, 'INFO');

      // ── Step 1: Query combined CV ──────────────────────────────────────────
      // Production : SELECT from HANA CV_PRICE_LIST_01
      // Dev/SQLite : mock from Customers + Materials (see _queryCombinedCV)
      const cvRows = await _queryCombinedCV(params);

      if (!cvRows.length) {
        await _updateJob(jobId, {
          status: 'DONE', totalRecords: 0, totalPackages: 0, processedPkgs: 0,
          csvData: Buffer.from('No records found for the given selection', 'utf8')
        });
        await _log(jobId, null, 'JOB_DONE', 'No records found — job completed with empty result', 'WARN');
        return;
      }

      // ── Step 2: Split into BATCH_SIZE sub-batches ─────────────────────────
      // Default 100 so that 1000 materials → 10 packages sent sequentially to CPI.
      // Override with env var BATCH_SIZE for testing or production tuning.
      const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '100', 10);
      const batches    = _chunkArray(cvRows, BATCH_SIZE);

      await _updateJob(jobId, {
        totalRecords:  cvRows.length,
        totalPackages: batches.length
      });

      console.log(`[VCP] Job ${jobId}: ${cvRows.length} records → ${batches.length} batches of ${BATCH_SIZE}`);

      // ── Steps 3-9 + 10-11: Loop per sub-batch — sequential: send → wait → next ──
      for (let i = 0; i < batches.length; i++) {
        const batch      = batches[i];
        const pkgId      = cds.utils.uuid();
        const fromRecord = i * BATCH_SIZE + 1;             // 1-based start index (global)
        const toRecord   = fromRecord + batch.length - 1;  // 1-based end index (global)

        // ── INSERT package record — status SENT, range recorded upfront ─────
        await INSERT.into(PriceListPackages).entries({
          ID:           pkgId,
          job_ID:       jobId,
          packageIndex: i + 1,
          status:       'SENT',
          recordCount:  batch.length,
          fromRecord,
          toRecord,
          sentAt:       new Date().toISOString(),
          retryCount:   0
        });
        await _log(jobId, pkgId, 'PKG_SENT',
          `Package ${i+1}/${batches.length} sent to CPI — items ${fromRecord}–${toRecord} (${batch.length} records)`, 'INFO');

        // Build VCP payload (KOMK + KOMP attributes per item)
        const batchPayload = _buildBatchPayload(batch, params);

        // Send to CPI and await response before processing next package (sequential).
        // Pass pkgId so retryCount can be updated in DB on transient failures.
        const cpiResponse = await _sendToCPI(batchPayload, pkgId);

        // ── Persist CPI response metadata into PriceListPackages ────────────
        // packageStatus is returned by real CPI and by mock-cpi.js.
        // Store successItems / errorItems / cpiMessageId for audit + retry analysis.
        const pkgStatus = cpiResponse.packageStatus || {};
        await UPDATE(PriceListPackages, pkgId).set({
          status:       'RECEIVED',
          receivedAt:   new Date().toISOString(),
          successItems: pkgStatus.successItems != null ? pkgStatus.successItems : batch.length,
          errorItems:   pkgStatus.errorItems   != null ? pkgStatus.errorItems   : 0,
          cpiMessageId: pkgStatus.cpiMessageId || pkgStatus.messageId || null
        });
        await _log(jobId, pkgId, 'PKG_RECEIVED',
          `Package ${i+1} received from CPI (items ${fromRecord}–${toRecord}) — success=${pkgStatus.successItems ?? batch.length} errors=${pkgStatus.errorItems ?? 0}`, 'INFO');

        // ── Log any item-level VCP errors returned by CPI ───────────────────
        if (cpiResponse.pricedItems) {
          for (const item of cpiResponse.pricedItems) {
            if (item.calculationStatus && item.calculationStatus !== 'Successful') {
              await _log(jobId, pkgId, 'VCP_ERROR',
                `Item ${item.itemId || item.matnr}: calculationStatus=${item.calculationStatus}`, 'ERROR', item.itemId || null);
            }
          }
        }

        // D-03: All B2B logic in CAP — extract conditions, calculate, enrich
        const outputRows = _mapResponseToOutputRows(cpiResponse, batch, params);

        // Incremental CSV write — avoids accumulating all rows in Node.js heap
        const csvChunk = _toCSV(outputRows, i === 0); // header only on first batch
        fs.appendFileSync(tmpFile, csvChunk, 'utf8');

        // Update progress counter
        await _updateJob(jobId, { processedPkgs: i + 1 });

        console.log(`[VCP] Job ${jobId}: batch ${i + 1}/${batches.length} done`);
      }

      // ── Step 12: Read temp file, save to DB blob + write Final_Price_File.csv ──
      const csvContent = fs.readFileSync(tmpFile, 'utf8');
      fs.unlinkSync(tmpFile);   // clean up /tmp

      // ── Write Final_Price_File.csv to db/data/ for inspection and handoff ──
      // Path resolves to <project-root>/db/data/Final_Price_File.csv
      const finalFilePath = require('path').resolve(__dirname, '../db/data/Final_Price_File.csv');
      fs.writeFileSync(finalFilePath, csvContent, 'utf8');
      console.log(`[VCP] Job ${jobId}: Final_Price_File.csv written → ${finalFilePath}`);

      await _updateJob(jobId, {
        status:  'DONE',
        csvData: Buffer.from(csvContent, 'utf8')
        // Phase 2: replace csvData BLOB with BTP Object Store upload + store URL
      });
      await _log(jobId, null, 'JOB_DONE',
        `Job completed — ${cvRows.length} materials priced across ${batches.length} package(s) → Final_Price_File.csv written`, 'INFO');

      console.log(`[VCP] Job ${jobId}: DONE (${cvRows.length} materials priced)`);

    } catch (err) {
      // Clean up temp file if it exists
      try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}

      console.error(`[VCP] Job ${jobId} FAILED:`, err);
      await _updateJob(jobId, {
        status:       'FAILED',
        errorMessage: String(err?.message || err).substring(0, 1000)
      });
      await _log(jobId, null, 'JOB_FAILED',
        String(err?.message || err).substring(0, 490), 'ERROR');
    }
  }


  // ════════════════════════════════════════════════════════════════════════════
  // DATA ACCESS: COMBINED CV QUERY  (D-01)
  // ════════════════════════════════════════════════════════════════════════════

  // ── _queryCombinedCV ─────────────────────────────────────────────────────────
  // D-01: 1 combined CV returns one flat row per (Customer × Material)
  // containing ALL fields: KOMK attributes + KOMP attributes + B2B enrichment.
  //
  // ╔══════════════════════════════════════════════════════════╗
  // ║  TO SWITCH TO REAL HANA CV (when CV is ready):          ║
  // ║  1. Comment out the mock block below                     ║
  // ║  2. Uncomment the PRODUCTION block                       ║
  // ║  3. Run: cds add hana && cf bind-service <hdi-service>   ║
  // ╚══════════════════════════════════════════════════════════╝
  async function _queryCombinedCV(params) {
    const {
      salesOrg, customerNo, validDate,
      materialType, materialPricingGroup, materialGroup3,
      materialNo, oldProductHierarchy, newProductHierarchy,
      division, deliveringPlant, materialStatus
    } = params;

    // ── PRODUCTION (uncomment when HANA CV is ready) ───────────────────────
    // const db = await cds.connect.to('db');
    // let q = SELECT.from('CV_PRICE_LIST_01')
    //           .where({ KUNNR: customerNo, VKORG: salesOrg });
    // // Apply optional UI filter params:
    // if (materialType)         q = q.and({ MTART: materialType });
    // if (materialPricingGroup) q = q.and({ KONDM: materialPricingGroup });
    // if (materialGroup3)       q = q.and(`PRODH like '${materialGroup3}%'`);
    // if (materialNo)           q = q.and({ MATNR: materialNo });
    // if (materialStatus)       q = q.and({ MSTAE: materialStatus });
    // if (newProductHierarchy)  q = q.and({ ZZPRODH4: newProductHierarchy });
    // if (oldProductHierarchy)  q = q.and({ ZZOLDPH2: oldProductHierarchy });
    // return db.run(q);

    // ── DEV / SQLite MOCK ──────────────────────────────────────────────────
    // Simulates the combined CV output structure.
    // Returns one row per (customer, material) with S/4-named fields.
    const customers = await SELECT.from(Customers)
      .where({ customerNo, salesOrg });

    if (!customers.length) {
      console.warn(`[VCP] No customer found: ${customerNo} / ${salesOrg}`);
      return [];
    }
    const c = customers[0];

    // Build material filter
    let matQuery = SELECT.from(Materials);
    if (materialType)         matQuery = matQuery.where({ materialType });
    if (materialNo)           matQuery = matQuery.and({ materialNo });
    if (materialStatus)       matQuery = matQuery.and({ matStatus: materialStatus });
    if (materialPricingGroup) matQuery = matQuery.and({ matPricingGroup: materialPricingGroup });

    const materials = await matQuery;

    // Map to combined CV row structure (S/4 field names)
    return materials.map(m => ({
      // ── KOMK fields (customer context — same on every row) ──────────────
      KUNNR:      c.customerNo,
      VKORG:      c.salesOrg,
      VTWEG:      c.distributionCh,    // ⚠ CRITICAL: MVKE base key
      SPART:      c.division,
      WAERS:      c.currency,          // → docCurrency
      KDGRP:      c.customerGroup,
      PLTYP:      c.priceListType,
      INCO1:      c.incoterms1,
      VKGRP:      c.salesGroup,
      MWSKZ:      c.taxCode,
      TAXK1:      c.taxClass1,
      KUNWE:      c.shipToNo,
      ALAND:      c.departureCountry,
      REGIO:      c.region,
      LAND1:      c.country,
      KDKG2:      c.custClassGrp2,
      ZZKVGR1:    c.custGrp1,
      ZZKVGR2:    c.custGrp2,
      ZZBSARK:    c.orderChannelType   || '',
      HIENR01:    c.hierNode1          || '',
      HIENR02:    c.hierNode2          || '',
      HIENR03:    c.hierNode3          || '',
      HIENR04:    c.hierNode4          || '',
      HIENR05:    c.hierNode5          || '',
      KALKS:      c.custPricingProc    || '',  // input for T683V
      VSBED:      c.shippingCond       || '',  // input for Route determination
      LZONE:      c.zzZone             || '',
      // Pricing procedure from T683V (dev: env var; prod: in CV join)
      KALSM:      process.env.VCP_PRICING_PROCEDURE || 'ZS10S1',
      AUART:      process.env.VCP_DOCUMENT_TYPE     || 'ZB2B',
      // Route (dev: empty; prod: TROLZ result in CV)
      ZZROUTE:    '',

      // ── KOMP fields (material context — different per row) ──────────────
      MATNR:      m.materialNo,
      MEINS:      m.baseUnit           || 'EA',
      KONDM:      m.matPricingGroup    || '',
      PMATN:      m.pricingRefMat      || m.materialNo,
      BONUS:      m.rebateGroup        || '',
      SPART_M:    m.division           || c.division || '',
      PRODH:      m.productHierarchy   || '',
      MFRGR:      m.freightGroup       || '',
      TRAGR:      m.transportGroup     || '',
      ZZVSTEL:    m.shippingPoint      || '',
      VARCOND:    m.variantCond        || '',
      TAXM1:      '',                           // MVKE.TAXM1 — add to schema
      ZZMAT_SBU:  m.sbu                || '',
      ZZPRODH4:   m.newProdHier4       || '',
      ZZPRODH5:   m.newProdHier5       || '',
      ZZOLDPH1:   m.oldProdHier1       || '',
      ZZOLDPH2:   m.oldProdHier2       || '',
      ZZOLDPH3:   m.oldProdHier3       || '',
      ZZMAT_GPH1: m.matGrpPharma1      || '',
      ZZMAT_GPH2: m.matGrpPharma2      || '',
      ZZMAT_GPH3: m.matGrpPharma3      || '',
      ZZMAT_GPH4: m.matGrpPharma4      || '',
      ZZMVGR1:    m.matGrp1            || '',
      ZZMVGR3:    m.matGrp3            || '',
      ZZCARRIER:  m.carrier            || '',
      ZSEM_IND:   m.semInd             || '',
      ZPRICE_IND: m.priceInd           || '',
      ZZPROMO1:   m.promo1             || '',
      ZZVOUCHER1: m.voucher1           || '',
      ZZZONE:     m.zzZone             || c.zzZone || '',

      // ── B2B enrichment fields (Material_02 equivalent — in combined CV) ─
      MAKTX:       m.description        || '',
      MAKTG:       m.descriptionLong    || '',
      BRGEW:       m.grossWeight        ?? '',
      NTGEW:       m.netWeight          ?? '',
      GEWEI:       m.weightUnit         || '',
      VOLUM:       m.volume             ?? '',
      VOLEH:       m.volumeUnit         || '',
      BRAND_ID:    m.brand              || '',
      MTPOS_MARA:  m.itemCatGrp         || '',
      KZUMW:       m.envRelevant        || '',
      STAWN:       m.tariffCode         || '',
      NORMT:       m.industryStdDesc    || '',
      ZZOLDPRODH:  m.chemCategory       || '',
      MSTAE:       m.matStatus          || '',
      TEMPB:       m.tempCondition      || '',
      BISMT:       m.oldMatNo           || '',
      TWPT:        m.priceBandCat       || '',
      VMSTA:       m.crossDistStatus    || '',
      STOFF:       m.hazardous          || '',
      CASNR:       m.casNumber          || '',
      LADGR:       m.loadingGroup       || '',
      PMATN_OUT:   m.pricingRefMat      || '',
      MTART:       m.materialType       || '',
      LADGR_OUT:   m.loadingGroup       || '',
    }));
  }


  // ════════════════════════════════════════════════════════════════════════════
  // VCP PAYLOAD BUILDER
  // ════════════════════════════════════════════════════════════════════════════

  // ── _buildBatchPayload ───────────────────────────────────────────────────────
  // Builds the JSON payload sent to CPI.
  // CPI receives this, splits into ≤100-item chunks, calls VCP per chunk.
  function _buildBatchPayload(cvRows, params) {
    const first = cvRows[0]; // KOMK is same for all rows — use first for header fields

    return {
      jobMetadata: {
        salesOrg:    params.salesOrg,
        validDate:   params.validDate,
        customer:    params.customerNo,
        recordCount: cvRows.length
      },
      docCurrency:             first.WAERS             || 'USD',
      locCurrency:             null,
      pricingProcedure:        first.KALSM             || 'ZS10S1',
      groupCondition:          false,
      itemConditionsRequired:  true,    // MUST be true to get conditions[] per item
      accessDateList: [
        { name: 'KOMK-PRSDT', value: params.validDate },
        { name: 'KOMK-FBUDA', value: params.validDate }
      ],
      items: cvRows.map((row, idx) => ({
        itemId:      String(idx + 1),
        externalId:  null,
        quantity:    { value: 1.0, unit: row.MEINS || 'EA' },
        exchRateType: 'M',
        exchRateDate: params.validDate,
        productDetails: {
          productId:             row.MATNR,  // ⚠ Must be NVARCHAR(40) value
          baseUnit:              row.MEINS || 'EA',
          alternateProductUnits: []
        },
        attributes: [
          ..._buildKomkAttributes(row, params),
          ..._buildKompAttributes(row)
        ]
      }))
    };
  }


  // ── _buildKomkAttributes ─────────────────────────────────────────────────────
  // Header-level attributes (same for all items). Source: CV KOMK fields.
  function _buildKomkAttributes(row, params) {
    return [
      { name: 'KOMK-VKORG',    values: [params.salesOrg]       },  // Sales Org — API Request
      { name: 'KOMK-VTWEG',    values: [row.VTWEG    || '']    },  // Dist.Channel — KNVV ⚠ CRITICAL
      { name: 'KOMK-SPART',    values: [row.SPART    || '']    },  // Division — KNVV
      { name: 'KOMK-AUART_SD', values: [row.AUART    || 'ZB2B']},  // Doc Type — TVAK (Pricing_Det.)
      { name: 'KOMK-KUNNR',    values: [params.customerNo]     },  // Customer — API Request
      { name: 'KOMK-VKORGAU',  values: [params.salesOrg]       },  // Ordering Sales Org — API
      { name: 'KOMK-KUNWE',    values: [row.KUNWE    || '']    },  // Ship-To — KNVP.KUNN2
      { name: 'KOMK-REGIO',    values: [row.REGIO    || '']    },  // Region — KNA1
      { name: 'KOMK-LAND1',    values: [row.LAND1    || '']    },  // Country — KNA1
      { name: 'KOMK-PLTYP',    values: [row.PLTYP    || '']    },  // Price List Type — KNVV
      { name: 'KOMK-INCO1',    values: [row.INCO1    || '']    },  // Incoterms — KNVV
      { name: 'KOMK-KDGRP',    values: [row.KDGRP    || '']    },  // Customer Group — KNVV
      { name: 'KOMK-VKGRP',    values: [row.VKGRP    || '']    },  // Sales Group — KNVV
      { name: 'KOMK-MWSKZ',    values: [row.MWSKZ    || '']    },  // Tax Code — KNVV
      { name: 'KOMK-WERKS',    values: [row.WERKS    || '']    },  // Plant — COALESCE(KNMT,MVKE)
      { name: 'KOMK-ZZKVGR1',  values: [row.ZZKVGR1  || '']   },  // Cust Group 1 (Z) — KNVV
      { name: 'KOMK-ZZKVGR2',  values: [row.ZZKVGR2  || '']   },  // Cust Group 2 (Z) — KNVV
      { name: 'KOMK-KDKG2',    values: [row.KDKG2    || '']    },  // Class Group — KNA1
      { name: 'KOMK-ZZBSARK',  values: [row.ZZBSARK  || '']   },  // Channel Type (Z) — VBAK
      { name: 'KOMK-HIENR01',  values: [row.HIENR01  || '']   },  // Hierarchy 1 — KNVH
      { name: 'KOMK-HIENR02',  values: [row.HIENR02  || '']   },  // Hierarchy 2 — KNVH
      { name: 'KOMK-HIENR03',  values: [row.HIENR03  || '']   },  // Hierarchy 3 — KNVH
      { name: 'KOMK-HIENR04',  values: [row.HIENR04  || '']   },  // Hierarchy 4 — KNVH
      { name: 'KOMK-HIENR05',  values: [row.HIENR05  || '']   },  // Hierarchy 5 — KNVH
      { name: 'KOMK-ALAND',    values: [row.ALAND    || '']    },  // Departure Country — TVST
      { name: 'KOMK-TAXK1',    values: [row.TAXK1    || '']    }   // Tax Class Cust — KNVV/KNVI
    ];
  }


  // ── _buildKompAttributes ─────────────────────────────────────────────────────
  // Item-level attributes (different per material). Source: CV KOMP fields.
  function _buildKompAttributes(row) {
    const ph = row.PRODH || '';
    return [
      { name: 'KOMP-MATNR',     values: [row.MATNR    || '']           },  // Material — MVKE ⚠ NVARCHAR(40)
      { name: 'KOMP-ZZKUNWE',   values: [row.KUNWE    || '']           },  // Ship-To extended (Z) — KNVP
      { name: 'KOMP-TAXM1',     values: [row.TAXM1    || '']           },  // Tax Class Mat — MVKE/MLAN
      { name: 'KOMP-PMATN',     values: [row.PMATN    || row.MATNR || '']},  // Pricing Ref Mat — MVKE
      { name: 'KOMP-KONDM',     values: [row.KONDM    || '']           },  // Mat Pricing Group — MVKE ⚠ KEY FIELD
      { name: 'KOMP-BONUS',     values: [row.BONUS    || '']           },  // Rebate Group — MVKE
      { name: 'KOMP-SPART',     values: [row.SPART_M  || row.SPART || ''] },  // Division item — MVKE
      { name: 'KOMP-PRODH1',    values: [ph.substring(0, 5)]           },  // PH Level 1 — MARA.PRODH[0:5]
      { name: 'KOMP-PRODH2',    values: [ph.substring(0, 10)]          },  // PH Level 2 — MARA.PRODH[0:10]
      { name: 'KOMP-PRODH3',    values: [ph]                           },  // PH Level 3 — MARA.PRODH (full)
      { name: 'KOMP-MFRGR',     values: [row.MFRGR    || '']           },  // Mat Freight Group — MARC
      { name: 'KOMP-ZZMVGR1',   values: [row.ZZMVGR1  || '']          },  // Mat Group 1 (Z) — MVKE
      { name: 'KOMP-ZZMVGR3',   values: [row.ZZMVGR3  || '']          },  // Mat Group 3 (Z) — MVKE
      { name: 'KOMP-ZZMAT_SBU', values: [row.ZZMAT_SBU || '']         },  // SBU (Z) — MARA
      { name: 'KOMP-ZZPRODH4',  values: [row.ZZPRODH4 || '']          },  // New PH 4 (Z) — MARA
      { name: 'KOMP-ZZPRODH5',  values: [row.ZZPRODH5 || '']          },  // New PH 5 (Z) — MARA
      { name: 'KOMP-ZZOLDPH1',  values: [row.ZZOLDPH1 || '']          },  // Old PH 1 (Z) — MARA
      { name: 'KOMP-ZZOLDPH2',  values: [row.ZZOLDPH2 || '']          },  // Old PH 2 (Z) — MARA
      { name: 'KOMP-ZZOLDPH3',  values: [row.ZZOLDPH3 || '']          },  // Old PH 3 (Z) — MARA
      { name: 'KOMP-ZZMAT_GPH1',values: [row.ZZMAT_GPH1 || '']        },  // Mat Grp Pharma 1 (Z) — MARA
      { name: 'KOMP-ZZMAT_GPH2',values: [row.ZZMAT_GPH2 || '']        },  // Mat Grp Pharma 2 (Z) — MARA
      { name: 'KOMP-ZZMAT_GPH3',values: [row.ZZMAT_GPH3 || '']        },  // Mat Grp Pharma 3 (Z) — MARA
      { name: 'KOMP-ZZMAT_GPH4',values: [row.ZZMAT_GPH4 || '']        },  // Mat Grp Pharma 4 (Z) — MARA
      { name: 'KOMP-ZZZONE',    values: [row.ZZZONE   || row.LZONE || ''] },  // Zone (Z) — KNVV/MARA
      { name: 'KOMP-ZSEM_IND',  values: [row.ZSEM_IND || '']          },  // Semiconductor Ind (Z) — MARA
      { name: 'KOMP-ZPRICE_IND',values: [row.ZPRICE_IND || '']        },  // Price Ind (Z) — MARA
      { name: 'KOMP-ZZPROMO1',  values: [row.ZZPROMO1 || '']          },  // Promo 1 (Z) — MARA
      { name: 'KOMP-ZZVOUCHER1',values: [row.ZZVOUCHER1 || '']        },  // Voucher (Z) — MARA
      { name: 'KOMP-ZZTRAGR',   values: [row.TRAGR    || '']           },  // Transport Group — MARA
      { name: 'KOMP-ZZVSTEL',   values: [row.ZZVSTEL  || '']          },  // Shipping Point (Z) — MVKE/MARC
      { name: 'KOMP-VARCOND',   values: [row.VARCOND  || '']          },  // Variant Condition — MVKE
      { name: 'KOMP-ZZCARRIER', values: [row.ZZCARRIER || '']         },  // Carrier (Z) — MARA
      { name: 'KOMP-ZZROUTE',   values: [row.ZZROUTE  || '']          }   // Route (Z) — TROLZ result
    ];
  }


  // ════════════════════════════════════════════════════════════════════════════
  // CPI INTEGRATION
  // ════════════════════════════════════════════════════════════════════════════

  // ── _sendToCPI ───────────────────────────────────────────────────────────────
  // Sends the batch payload to CPI. CPI's role (simplified by D-03):
  //   1. Receive batch (≤100 items)
  //   2. Call VCP Stateless Pricing API
  //   3. Collect raw VCP responses (items[].conditions[])
  //   4. Return raw pricedItems to CAP
  //
  // pkgId: UUID of the PriceListPackages row — retryCount is incremented in DB on each retry.
  //
  // ╔════════════════════════════════════════════════════════════╗
  // ║  TO SWITCH TO REAL CPI (when iFlow is ready):             ║
  // ║  1. Set CPI_IFLOW_URL in .env (or BTP UPS)                ║
  // ║  2. Set CPI_USER and CPI_PASSWORD in .env                 ║
  // ║  3. The stub auto-disables when CPI_IFLOW_URL is set      ║
  // ╚════════════════════════════════════════════════════════════╝
  async function _sendToCPI(batchPayload, pkgId) {
    const cpiUrl  = process.env.CPI_IFLOW_URL;
    const cpiUser = process.env.CPI_USER;
    const cpiPwd  = process.env.CPI_PASSWORD;

    if (!cpiUrl) {
      // ── Dev stub active (no CPI_IFLOW_URL set) ────────────────────────
      console.log(`[VCP] Dev stub active — mocking CPI+VCP for ${batchPayload.items?.length} items`);
      return _cpiDevStub(batchPayload);
    }

    // ── Real CPI HTTP call ─────────────────────────────────────────────
    const authHeader = 'Basic ' + Buffer.from(`${cpiUser}:${cpiPwd}`).toString('base64');

    let attempt = 0;
    const maxRetries = 3;
    const delays     = [1000, 2000, 4000]; // exponential backoff (ms)

    while (attempt < maxRetries) {
      try {
        // Note: global fetch available in Node 18+
        const http_fetch = globalThis.fetch ||
          (() => { throw new Error('fetch not available — use Node 18+ or install node-fetch'); })();

        const res = await http_fetch(cpiUrl, {
          method:  'POST',
          headers: {
            'Content-Type':  'application/json',
            'Authorization': authHeader
          },
          body: JSON.stringify(batchPayload)
        });

        if (res.ok) return res.json();

        const errText = await res.text();
        throw new Error(`CPI HTTP ${res.status}: ${errText.substring(0, 500)}`);

      } catch (err) {
        attempt++;
        if (attempt >= maxRetries) throw err;
        // Persist retry count into PriceListPackages for audit visibility
        if (pkgId) {
          try { await UPDATE(PriceListPackages, pkgId).set({ retryCount: attempt }); } catch (_) {}
        }
        console.warn(`[VCP] CPI attempt ${attempt} failed: ${err.message}. Retrying in ${delays[attempt-1]}ms...`);
        await new Promise(r => setTimeout(r, delays[attempt - 1]));
      }
    }
  }


  // ── _cpiDevStub ──────────────────────────────────────────────────────────────
  // Simulates raw CPI + VCP response.
  // Returns the same structure the real CPI iFlow would return to CAP:
  //   pricedItems[].conditions[] with active (W) and inactive (Y) conditions.
  function _cpiDevStub(batchPayload) {
    return {
      pricedItems: (batchPayload.items || []).map(item => ({
        itemId:            item.itemId,
        matnr:             item.productDetails?.productId,
        calculationStatus: 'Successful',
        netPrice:          7.50,
        netValue:          7.50,
        // conditions[] — raw VCP response structure
        // inactiveFlag: 'W' = active, 'Y' = inactive (must be filtered in _extractConditionRate)
        conditions: [
          {
            conditionType:        'ZR02',
            conditionTypeDescription: 'Local Price',
            conditionRate:        10.00,
            inactiveFlag:         'W',   // ← ACTIVE: use this
            conditionTable:       'A580',
            conditionCurrency:    batchPayload.docCurrency || 'USD'
          },
          {
            conditionType:        'ZMPH',
            conditionTypeDescription: 'Global PH Discounts',
            conditionRate:        -25.000,  // negative = discount%
            inactiveFlag:         'W',
            conditionTable:       'A815',
            conditionCurrency:    'P1'
          },
          {
            conditionType:        'PBUD',
            conditionTypeDescription: 'Price book - Basis',
            conditionRate:        1.000,
            inactiveFlag:         'Y',   // ← INACTIVE: skip this
            conditionTable:       'A527'
          }
          // ZRCU (Customer Price) intentionally absent — not all materials have one
          // When present it looks like:
          // { conditionType: 'ZRCU', conditionRate: 8.50, inactiveFlag: 'W', ... }
        ]
      }))
    };
  }


  // ════════════════════════════════════════════════════════════════════════════
  // B2B OUTPUT: EXTRACTION + CALCULATION + ENRICHMENT  (D-03)
  // ALL field logic is in CAP — CPI only returns raw VCP conditions
  // ════════════════════════════════════════════════════════════════════════════

  // ── _mapResponseToOutputRows ─────────────────────────────────────────────────
  // Maps raw VCP conditions + CV row enrichment → 36-column B2B output row.
  // (37 columns minus Field 33 Hierarchy Check which is skipped per D-04)
  function _mapResponseToOutputRows(cpiResponse, cvRows, params) {
    return (cpiResponse.pricedItems || []).map((item, idx) => {
      const row   = cvRows[idx];    // match by index (same order as sent in batch)
      const conds = item.conditions || [];

      // ── Price extraction from VCP conditions ─────────────────────────────
      const listPrice     = _extractConditionRate(conds, ['ZR02', 'ZR00']);
      const discountRate  = _extractConditionRate(conds, ['ZMAT', 'ZMPH', 'ZMPG', 'RA01']);
      const customerPrice = _extractConditionRate(conds, ['ZRCU']);

      // ── Calculated fields ─────────────────────────────────────────────────
      // discountRate is negative (e.g. -25.0 means 25% off)
      const discountPrice = (listPrice != null && discountRate != null)
        ? Math.round(listPrice * (1 + discountRate / 100) * 100) / 100
        : listPrice;

      const candidates = [discountPrice, customerPrice].filter(v => v != null);
      const bestPrice  = candidates.length ? Math.min(...candidates) : listPrice;

      // ── Chemical Indicator (from original R3 ABAP logic) ─────────────────
      const chemInd = _chemicalIndicator(row);

      return {
        // ── Input params (static per job) ───────────────────────────────────
        'Effective Date':           params.validDate,
        'Customer Number':          row.KUNNR,
        'Material Number':          row.MATNR,

        // ── Pricing (from VCP conditions) ───────────────────────────────────
        'List Price':               listPrice     ?? '',
        'Discount Rate %':          discountRate  ?? '',
        'Discount Price':           discountPrice ?? '',
        'Customer Price':           customerPrice ?? '',
        'Best Price':               bestPrice     ?? '',
        'Currency':                 row.WAERS     || '',

        // ── Master data enrichment (from combined CV row) ───────────────────
        'Gross Weight':             row.BRGEW     ?? '',
        'Net Weight':               row.NTGEW     ?? '',
        'Unit of Weight':           row.GEWEI     || '',
        'Volume':                   row.VOLUM     ?? '',
        'Volume Unit':              row.VOLEH     || '',
        'Brand':                    row.BRAND_ID  || '',
        'Material Description':     row.MAKTX     || '',
        'Material Desc (Long)':     row.MAKTG     || '',
        'Item Category Group':      row.MTPOS_MARA|| '',
        'Material Pricing Group':   row.KONDM     || '',
        'Environmentally Relev.':   row.KZUMW     || '',
        'Tariff Code':              row.STAWN     || '',
        'Industry Standard Desc':   row.NORMT     || '',
        'Chemical Category':        row.ZZOLDPRODH|| '',
        'Chemical Indicator':       chemInd,        // Calculated from MTPOS_MARA + PRODH
        'Material Status':          row.MSTAE     || '',
        'Material Freight Group':   row.MFRGR     || '',
        'Temperature Cond.':        row.TEMPB     || '',
        'Old Material Number':      row.BISMT     || '',
        'Merck SBU':                row.ZZMAT_SBU || '',
        'Loading Group':            row.LADGR     || '',
        'Price Band Category':      row.TWPT      || '',
        'Cross-Distr Status':       row.VMSTA     || '',
        'Pricing Ref. Material':    row.PMATN_OUT || '',
        // Field 33 'Hierarchy Check Flag': SKIPPED — D-04 deferred to Phase 2
        'Hazardous Items':          row.STOFF     || '',
        'CAS Number':               row.CASNR     || '',
        // 'DEA Items': OPEN ITEM — compliance logic not yet defined
      };
    });
  }


  // ── _extractConditionRate ────────────────────────────────────────────────────
  // Finds the first ACTIVE condition (inactiveFlag='W') matching any of the
  // given condition types. Returns the conditionRate as float, or null.
  // ⚠ Always filter by inactiveFlag='W' — 'Y' means inactive/overridden.
  function _extractConditionRate(conditions, types) {
    const match = conditions.find(c =>
      c.conditionType && types.includes(c.conditionType) && c.inactiveFlag === 'W'
    );
    return match != null ? parseFloat(match.conditionRate) : null;
  }


  // ── _chemicalIndicator ───────────────────────────────────────────────────────
  // Re-implemented from original R3 ABAP logic (ALPINO_VCP_DESIGN_V11.docx §3.4.2.1)
  //   IF   MTPOS = 'ZDEA'         → 'D'  (DEA controlled item)
  //   ELIF PRODH first 2 = '47'   → 'C'  (Chemical)
  //   ELIF PRODH first 2 = '34'   → 'E'  (Explosive)
  //   ELSE                        → 'R'  (Regular)
  function _chemicalIndicator(row) {
    const mtpos = (row.MTPOS_MARA || '').trim();
    const prodh = (row.PRODH      || row.ZZOLDPRODH || '');
    if (mtpos === 'ZDEA')                    return 'D';
    if (prodh.substring(0, 2) === '47')      return 'C';
    if (prodh.substring(0, 2) === '34')      return 'E';
    return 'R';
  }


  // ════════════════════════════════════════════════════════════════════════════
  // UTILITIES
  // ════════════════════════════════════════════════════════════════════════════

  // ── _toCSV ───────────────────────────────────────────────────────────────────
  // Converts an array of row objects to RFC 4180 CSV string.
  // includeHeader: true for first batch only (avoid repeated header lines).
  function _toCSV(rows, includeHeader = true) {
    if (!rows.length) return '';
    const headers = Object.keys(rows[0]);
    const escape  = v => {
      const s = String(v ?? '');
      return (s.includes(',') || s.includes('"') || s.includes('\n'))
        ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = rows.map(r => headers.map(h => escape(r[h])).join(','));
    return (includeHeader ? [headers.join(','), ...lines] : lines).join('\n') + '\n';
  }


  // ── _chunkArray ──────────────────────────────────────────────────────────────
  // Splits an array into chunks of a given size.
  function _chunkArray(arr, size) {
    const chunks = [];
    for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
    return chunks;
  }


  // ── _updateJob ───────────────────────────────────────────────────────────────
  // Convenience wrapper for UPDATE PriceListJobs.
  async function _updateJob(jobId, fields) {
    await UPDATE(PriceListJobs, jobId).set(fields);
  }


  // ── _log ─────────────────────────────────────────────────────────────────────
  // Writes one row to PricingLog.
  // action    : e.g. 'JOB_STARTED', 'PKG_SENT', 'PKG_RECEIVED', 'VCP_ERROR',
  //             'JOB_DONE', 'JOB_FAILED'
  // severity  : 'INFO' | 'WARN' | 'ERROR'
  // itemId    : MATNR for item-level errors, null for job/package-level entries
  // Never throws — log failures must not abort the main pipeline.
  async function _log(jobId, pkgId, action, message, severity, itemId) {
    try {
      await INSERT.into(PricingLog).entries({
        ID:        cds.utils.uuid(),
        job_ID:    jobId,
        pkg_ID:    pkgId  || null,
        itemId:    itemId || null,
        action,
        message:   String(message || '').substring(0, 500),
        severity:  severity || 'INFO',
        loggedBy:  'VCP_COCKPIT'
      });
    } catch (e) {
      // Never let log failures kill the main pipeline
      console.warn('[VCP] _log failed:', e.message);
    }
  }

}); // end module.exports
