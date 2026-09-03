// ═══════════════════════════════════════════════════════════════════════════════
// VCP SERVICE — srv/vcp-service.cds
// Project  : Merck B2B Price File
// Scope    : B2B Price File generation only
//            Webshop real-time API is OUT OF SCOPE for this service.
//
// Consumers:
//   UI      — Fiori Elements / custom frontend
//             Calls generatePriceList → polls getPriceListStatus → downloadPriceList
//   CAP     — vcp-service.js handles all business logic internally
//             CPI interaction is internal (not exposed as OData)
//
// NOT in this service:
//   - Webshop real-time pricing endpoints
//   - CPI iFlow API definition (CPI team owns that)
//   - VCPRequests / VCPResponse entities (Webshop channel → admin-service)
//   - PricingConditions (condition admin → admin-service)
// ═══════════════════════════════════════════════════════════════════════════════

using { merck.vcp } from '../db/schema';

service VCPService @(path: '/vcp') {

  // ── Job monitoring (read-only) ────────────────────────────────────────────
  // UI can read job status and package progress.
  // csvData is excluded — delivered only via downloadPriceList action (avoids
  // streaming a large binary on every OData list call).

  @readonly
  entity PriceListJobs     as projection on vcp.PriceListJobs
    excluding { csvData };

  @readonly
  entity PriceListPackages as projection on vcp.PriceListPackages;

  @readonly
  entity PricingLog        as projection on vcp.PricingLog;


  // ── Action: Trigger B2B Price File generation ─────────────────────────────
  // POST /vcp/generatePriceList
  //
  // Creates a PriceListJobs record (status: PENDING) and fires async processing
  // via setImmediate. Returns jobId immediately — do NOT wait for completion.
  //
  // Mandatory  : salesOrg, customerNo, validDate
  // Optional   : all filter range fields (null = no filter applied)
  // Returns    : { jobId: UUID, status: 'PENDING' }
  //
  // UI pattern : POST → get jobId → poll getPriceListStatus every 5s
  //              → when status=DONE → call downloadPriceList
  action generatePriceList(
    // Mandatory
    salesOrg         : String(4),    // VKORG             — single
    customerNo       : String(10),   // KNA1-KUNNR        — range from (mandatory)
    validDate        : Date,         // DATAB             — effective pricing date
    // Optional filter ranges (null = no filter)
    customerNoTo     : String(10),   // KNA1-KUNNR        — range to
    materialNo       : String(40),   // MARA-MATNR        — range from
    materialNoTo     : String(40),   // MARA-MATNR        — range to
    materialType     : String(4),    // MARA-MTART
    matPricingGroup  : String(2),    // MVKE-KONDM
    materialGroup3   : String(18),   // MARA-PRODH3
    oldProdHier      : String(18),   // MARA-ZZOLDPH2
    newProdHier      : String(18),   // MARA-ZZPRODH4
    division         : String(2),    // MVKE-SPART        — single
    deliveringPlant  : String(4),    // KNMT-WERKS/MVKE-DWERK
    matStatus        : String(2)     // MARA-MSTAE
  ) returns {
    jobId         : UUID;
    totalPackages : Integer;   // D-10: UI shows 'sending package X of N' immediately
    status        : String;    // always 'PENDING' on success
  };


  // ── Function: Poll job progress ───────────────────────────────────────────
  // GET /vcp/getPriceListStatus(jobId='<uuid>')
  //
  // UI calls this every ~5 seconds to update the progress bar.
  // progressPct = (processedPackages / totalPackages) * 100
  //
  // Status transitions:
  //   PENDING  → job created, processing not yet started
  //   RUNNING  → CV query done, CPI calls in progress
  //   DONE     → CSV ready, call downloadPriceList
  //   FAILED   → see errorMessage
  function getPriceListStatus(jobId : UUID) returns {
    status            : String;
    processedPackages : Integer;
    totalPackages     : Integer;
    totalRecords      : Integer;
    progressPct       : Integer;   // 0-100
    errorMessage      : String;    // null unless FAILED
  };


  // ── Action: Download completed CSV ────────────────────────────────────────
  // POST /vcp/downloadPriceList
  //
  // Returns the 36-column B2B Price File CSV as a string.
  // Only available when job status = DONE.
  // Returns 404 if job not found or not yet complete.
  //
  // Note: csvContent is a LargeString — for very large files (>50 MB) consider
  //       switching to a streaming download or BTP Object Store pre-signed URL.
  action downloadPriceList(jobId : UUID) returns {
    csvContent : LargeString;
  };

}
