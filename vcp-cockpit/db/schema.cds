// ═══════════════════════════════════════════════════════════════════════════════
// VCP COCKPIT — db/schema.cds
// Project  : Merck B2B Price File & Webshop Integration
// Doc Ref  : ALPINO_VCP_DESIGN_V11.docx
// Namespace: merck.vcp
//
// Data flow:
//   S/4HANA R3  ──SLT──▶  HANA DB (tables)
//   HANA DB     ──CVs──▶  1 combined Calculation View (CV_PRICE_LIST_01)
//   CV          ──CAP──▶  _queryCombinedCV() → assembles KOMK/KOMP per row
//   CAP         ──CPI──▶  VCP Stateless Pricing API (≤100 items/call in CPI)
//   CPI         ──CAP──▶  Raw VCP conditions → CAP maps to 36-column CSV
//
// SLT field transformations (applied during replication):
//   MATNR  : CHAR(18)   → NVARCHAR(40)   must be consistent across ALL tables
//   BISMT  : CHAR(18)   → NVARCHAR(40)   maps to KOMP-ZZBISMT — must match MATNR
//   VAKEY  : CHAR(100)  → NVARCHAR(200)  each MATNR in key adds +22 chars
//   Dates  : DATS(8)    → DATE           "00000000" → NULL, "99991231" → max date
//   Amounts: CURR(11,2) → DECIMAL(15,2)  never cast to FLOAT
//
// Sections:
//   1 — Master Data          Customers, Materials   (SLT-replicated, natural keys)
//   2 — Pricing Conditions   PricingConditions      (SLT-replicated, A* tables)
//   3 — Batch Price List     PriceListJobs, PriceListPackages
//   4 — Audit Log            PricingLog
//
// Not in this file (goes in admin-service / separate concern):
//   VCPRequests, VCPRequestItems, VCPResponse, VCPResponseItems  (Webshop channel)
// ═══════════════════════════════════════════════════════════════════════════════

namespace merck.vcp;
using { cuid, managed } from '@sap/cds/common';


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 1 — MASTER DATA
// Source    : S/4HANA R3 via SLT replication
// Keys      : Natural S/4 primary keys (NOT cuid)
// Reason    : SLT uses the S/4 source key for INSERT/UPDATE/DELETE upserts.
//             Using cuid here would cause SLT to create duplicate records on
//             every sync instead of updating existing ones.
// ───────────────────────────────────────────────────────────────────────────────

// Customer master
// HANA CV   : Customer_01 (in 5-CV design) / CV_PRICE_LIST_01 (combined CV)
// S/4 base  : KNVV (primary) + KNA1 + KNVP + KNVH + KNVI + KNKK + KNMT
// VCP role  : Provides all KOMK header-level attributes for the pricing call
entity Customers : managed {
  key customerNo       : String(10);      // KNA1-KUNNR        | KOMK-KUNNR

  // ── Sales Area (KNVV) ──────────────────────────────────────────────────────
      salesOrg         : String(4);       // VKORG             | KOMK-VKORG
      distributionCh   : String(2);       // VTWEG             | KOMK-VTWEG ⚠ MANDATORY — MVKE base key
      division         : String(2);       // SPART             | KOMK-SPART
      currency         : String(3);       // WAERS             | docCurrency in VCP request
      pricingGroup     : String(2);       // KONDA             | KOMK-KONDA
      customerGroup    : String(2);       // KDGRP             | KOMK-KDGRP
      priceListType    : String(2);       // PLTYP             | KOMK-PLTYP
      incoterms1       : String(3);       // INCO1             | KOMK-INCO1
      salesGroup       : String(3);       // VKGRP             | KOMK-VKGRP
      taxCode          : String(2);       // MWSKZ             | KOMK-MWSKZ
      taxClass1        : String(1);       // TAXK1             | KOMK-TAXK1 (overridden by KNVI.TAXKD cross-border)
      custPricingProc  : String(1);       // KALKS             | input for T683V lookup → KALSM
      shippingCond     : String(2);       // VSBED             | input for TROLZ lookup → ROUTE

  // ── General Data (KNA1) ────────────────────────────────────────────────────
      name             : String(100);     // NAME1
      country          : String(3);       // LAND1             | KOMK-LAND1
      region           : String(3);       // REGIO             | KOMK-REGIO
      custClassGrp2    : String(2);       // KDKG2             | KOMK-KDKG2

  // ── Customer Hierarchy (KNVH, date-valid join) ─────────────────────────────
  // Required for hierarchy-based pricing conditions (e.g. ZMPH at hierarchy level)
      hierNode1        : String(10);      // HIENR01           | KOMK-HIENR01
      hierNode2        : String(10);      // HIENR02           | KOMK-HIENR02
      hierNode3        : String(10);      // HIENR03           | KOMK-HIENR03
      hierNode4        : String(10);      // HIENR04           | KOMK-HIENR04
      hierNode5        : String(10);      // HIENR05           | KOMK-HIENR05

  // ── Ship-To Partner (KNVP, PARVW='SH') ────────────────────────────────────
      shipToNo         : String(10);      // KNVP-KUNN2        | KOMK-KUNWE + KOMP-ZZKUNWE

  // ── Departure Country — via Route_Determination CV (TVST) ─────────────────
      departureCountry : String(3);       // TVST-LAND1 (via MVKE.ZZVSTEL) | KOMK-ALAND

  // ── Custom Z-Fields (KNVV) ─────────────────────────────────────────────────
      custGrp1         : String(3);       // ZZKVGR1           | KOMK-ZZKVGR1
      custGrp2         : String(3);       // ZZKVGR2           | KOMK-ZZKVGR2
      orderChannelType : String(4);       // ZZBSARK           | KOMK-ZZBSARK
      zzZone           : String(2);       // LZONE             | KOMP-ZZZONE
}


// Material master
// HANA CV   : Material_01 (VCP KOMP attrs) + Material_02 (B2B enrichment) → both in combined CV
// S/4 base  : MVKE (primary) + MARA + MARC + KNMT + MARM
// VCP role  : Provides all KOMP item-level attributes per material
// B2B role  : Provides all enrichment columns in the 36-column output CSV
// ⚠ VTWEG from Customers.distributionCh MUST be resolved before querying this
//   (MVKE base key = MATNR + VKORG + VTWEG)
entity Materials : managed {
  key materialNo         : String(40);    // MATNR (NVARCHAR(40) via SLT — was CHAR(18))

  // ── Descriptions (MAKT) — B2B output ──────────────────────────────────────
      description        : localized String(100);  // MAKTX | B2B: Material Description
      descriptionLong    : localized String(300);  // MAKTG | B2B: Material Desc (Long)

  // ── Sales Data (MVKE) — KOMP attributes ────────────────────────────────────
      division           : String(2);     // SPART             | KOMP-SPART
      pricingRefMat      : String(40);    // PMATN             | KOMP-PMATN (fallback: use MATNR)
      matPricingGroup    : String(2);     // KONDM             | KOMP-KONDM ⚠ KEY condition field
      rebateGroup        : String(2);     // BONUS             | KOMP-BONUS
      variantCond        : String(10);    // VARCOND           | KOMP-VARCOND
      crossDistStatus    : String(2);     // VMSTA             | B2B output
      matGrp1            : String(3);     // MVGR1             | KOMP-ZZMVGR1
      matGrp3            : String(3);     // MVGR2/3 (Z)       | KOMP-ZZMVGR3

  // ── General Material Data (MARA) — KOMP + B2B output ──────────────────────
      materialType       : String(4);     // MTART             | UI filter
      materialGroup      : String(9);     // MATKL
      baseUnit           : String(3);     // MEINS             | quantity.unit in VCP request
      productHierarchy   : String(18);    // PRODH             | KOMP-PRODH1[0:5] / PRODH2[0:10] / PRODH3[full]
      matStatus          : String(2);     // MSTAE             | UI filter + B2B output
      itemCatGrp         : String(4);     // MTPOS_MARA        | Chemical Indicator logic (ZDEA→D)
      freightGroup       : String(8);     // MFRGR             | KOMP-MFRGR + B2B output
      transportGroup     : String(4);     // TRAGR             | KOMP-ZZTRAGR + Route_Determination input
      grossWeight        : Decimal(13,3); // BRGEW             | B2B output
      netWeight          : Decimal(13,3); // NTGEW             | B2B output
      weightUnit         : String(3);     // GEWEI             | B2B output
      volume             : Decimal(13,3); // VOLUM             | B2B output
      volumeUnit         : String(3);     // VOLEH             | B2B output
      brand              : String(3);     // BRAND_ID          | B2B output
      envRelevant        : String(1);     // KZUMW             | B2B output
      industryStdDesc    : String(18);    // NORMT             | B2B output
      chemCategory       : String(18);    // ZZOLDPRODH        | B2B output (Chemical Category)
      priceBandCat       : String(2);     // TWPT              | B2B output
      hazardous          : String(1);     // STOFF             | B2B output
      oldMatNo           : String(40);    // BISMT (NVARCHAR(40) via SLT) | B2B output ⚠ match MATNR length
      tempCondition      : String(1);     // TEMPB             | B2B output

  // ── Custom Z-Fields (MARA) — KOMP attributes ──────────────────────────────
      sbu                : String(10);    // ZZMAT_SBU         | KOMP-ZZMAT_SBU + B2B output
      newProdHier4       : String(18);    // ZZPRODH4          | KOMP-ZZPRODH4  + UI filter
      newProdHier5       : String(18);    // ZZPRODH5          | KOMP-ZZPRODH5
      oldProdHier1       : String(18);    // ZZOLDPH1          | KOMP-ZZOLDPH1
      oldProdHier2       : String(18);    // ZZOLDPH2          | KOMP-ZZOLDPH2  + UI filter
      oldProdHier3       : String(18);    // ZZOLDPH3          | KOMP-ZZOLDPH3
      matGrpPharma1      : String(10);    // ZZMAT_GPH1        | KOMP-ZZMAT_GPH1
      matGrpPharma2      : String(10);    // ZZMAT_GPH2        | KOMP-ZZMAT_GPH2
      matGrpPharma3      : String(10);    // ZZMAT_GPH3        | KOMP-ZZMAT_GPH3
      matGrpPharma4      : String(10);    // ZZMAT_GPH4        | KOMP-ZZMAT_GPH4
      zzZone             : String(2);     // ZZZONE            | KOMP-ZZZONE
      semInd             : String(1);     // ZSEM_IND          | KOMP-ZSEM_IND
      priceInd           : String(1);     // ZPRICE_IND        | KOMP-ZPRICE_IND
      promo1             : String(10);    // ZZPROMO1          | KOMP-ZZPROMO1
      voucher1           : String(10);    // ZZVOUCHER1        | KOMP-ZZVOUCHER1
      carrier            : String(10);    // ZZCARRIER         | KOMP-ZZCARRIER

  // ── Plant Data (MARC) — KOMP + B2B output ─────────────────────────────────
  // Plant resolved in CV: COALESCE(KNMT.WERKS, MVKE.DWERK) — customer-specific beats default
      shippingPoint      : String(4);     // ZZVSTEL (Z)       | KOMP-ZZVSTEL + Route_Determination input
      tariffCode         : String(17);    // STAWN             | B2B output
      casNumber          : String(15);    // CASNR             | B2B output
      loadingGroup       : String(4);     // LADGR             | B2B output
      matStatusPlant     : String(2);     // MMSTA             | UI filter (plant-level status)
}


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 2 — PRICING CONDITIONS
// Source    : S/4HANA via SLT — KONH, KONP, KONM, KONW + all A* condition tables
// VCP role  : VCP reads these directly via SDI/DP Agent — NOT read by this CAP service
//             This entity exists for local dev/debugging and condition administration.
//
// ⚠ Design flag — UUID key vs SLT:
//   UUID is practical for local SQLite dev. In production, SLT replicates using the
//   S/4 condition record natural key (composite: condition type + key combination fields
//   varies per A* table). Phase 2: replace UUID key with S/4 composite key to support
//   proper SLT upserts (update/delete by S/4 key).
// ───────────────────────────────────────────────────────────────────────────────

entity PricingConditions : managed {
  key ID              : UUID         @cds.on.insert: $uuid;  // Auto-generated; see flag above
      conditionType   : String(4);   // KSCHL — e.g. ZR02, ZR00, ZRCU, ZMAT, ZMPH, ZMPG, RA01
      salesOrg        : String(4);   // VKORG
      distributionCh  : String(2);   // VTWEG
      customer        : Association to Customers;
      material        : Association to Materials;
      validFrom       : Date;        // DATAB (DATS → DATE via SLT; "00000000" → NULL)
      validTo         : Date;        // DATBI (DATS → DATE via SLT; "99991231" → 9999-12-31)
      amount          : Decimal(15,2); // KBETR — ⚠ never FLOAT; cross-ref TCURX for decimals
      currency        : String(3);   // WAERS
      scaleBasis      : String(3)    @assert.range enum { C; D; }; // C=Qty-based, D=Value-based
      conditionUnit   : String(3);   // KMEIN
      isDeleted       : Boolean      default false;
}


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 3 — BATCH PRICE LIST GENERATION  (B2B Price File channel)
// Doc ref   : ALPINO_VCP_DESIGN_V11.docx §3.4.2
// Meeting   : 01-Sep-2026 (Elisabeth + Sascha)
//
// Pipeline (corrected architecture):
//   CAP  — _queryCombinedCV()    : 1 HANA CV query → all KOMK+KOMP+enrichment fields
//   CAP  — _buildBatchPayload()  : builds VCP JSON attributes array from CV rows
//   CAP  — _sendToCPI()          : sends sub-batch (≤1000) to CPI iFlow
//   CPI  — splits into chunks    : ≤100 items per VCP API call (hard API limit)
//   CPI  — calls VCP             : raw conditions[] returned to CAP
//   CAP  — _mapResponseToOutputRows() : extracts ZR02/ZRCU/ZMPH, calculates prices, enriches
//   CAP  — _toCSV()              : writes 36-column CSV incrementally to /tmp
//
// Decisions applied:
//   D-01  1 combined CV  (not 5 separate CVs)
//   D-02  BATCH_SIZE = 1000 items per CPI call (env var, can increase)
//   D-03  B2B field logic in CAP (not CPI) — CPI returns raw VCP conditions
//   D-04  Field 33 (Hierarchy Check Flag) skipped — deferred to Phase 2
//   D-05  UI Log View deferred — entity kept for backend job tracking only
// ───────────────────────────────────────────────────────────────────────────────

// One record per B2B Price File generation run
// jobId returned immediately to UI — UI polls getPriceListStatus until DONE
entity PriceListJobs : cuid, managed {

  // ── Job state ──────────────────────────────────────────────────────────────
      status           : String(20) @assert.range enum {
                           PENDING;   // created, setImmediate fired, not yet started
                           RUNNING;   // _queryCombinedCV done, CPI calls in progress
                           DONE;      // all batches received, CSV saved
                           FAILED;    // error in CV query, CPI call, or CSV write
                         };

  // ── UI Input Parameters (§3.4.2.1) ────────────────────────────────────────
  // Stored here so failed jobs can be inspected, re-run, or audited
      salesOrg         : String(4)   @mandatory;   // VKORG — single, mandatory
      customerNo       : String(10)  @mandatory;   // KNA1-KUNNR range start, mandatory
      customerNoTo     : String(10);               // KNA1-KUNNR range end
      validDate        : Date        @mandatory;   // DATAB — effective pricing date
      // Optional filter ranges:
      materialNo       : String(40);               // MARA-MATNR range from
      materialNoTo     : String(40);               // MARA-MATNR range to
      materialType     : String(4);                // MARA-MTART
      matPricingGroup  : String(2);                // MVKE-KONDM
      materialGroup3   : String(18);               // MARA-PRODH3
      oldProdHier      : String(18);               // MARA-ZZOLDPH2
      newProdHier      : String(18);               // MARA-ZZPRODH4
      division         : String(2);                // MVKE-SPART (single)
      deliveringPlant  : String(4);                // KNMT-WERKS / MVKE-DWERK
      matStatus        : String(2);                // MARA-MSTAE

  // ── Progress counters ──────────────────────────────────────────────────────
      totalRecords     : Integer;    // materials returned by CV query
      totalPackages    : Integer;    // CPI sub-batch calls planned (ceil(records/BATCH_SIZE))
      processedPkgs    : Integer     default 0;  // CPI calls completed so far → progressPct

  // ── Output ─────────────────────────────────────────────────────────────────
      csvData          : LargeBinary;  // 36-column B2B CSV as blob
                                       // ⚠ Phase 2: replace with BTP Object Store URL (String)
                                       //   when file size exceeds HANA BLOB practical limit
      errorMessage     : String(1000); // populated on FAILED; truncated at 1000 chars

  // ── Package records (one per CPI call) ─────────────────────────────────────
      packages         : Composition of many PriceListPackages on packages.job = $self;
}


// One record per CPI iFlow call — for progress tracking and retry analysis
// No managed aspect: lifecycle fully controlled by _processJob()
entity PriceListPackages : cuid {
      job              : Association to PriceListJobs;
      packageIndex     : Integer     @mandatory;   // 1-based sequence
      status           : String(20)  @assert.range enum {
                           PENDING; SENT; RECEIVED; FAILED;
                         };
      recordCount      : Integer;    // materials in this sub-batch (last may be < BATCH_SIZE)
      fromRecord       : Integer;    // 1-based global index of first item in this package
      toRecord         : Integer;    // 1-based global index of last item in this package
      successItems     : Integer;    // items priced OK — from CPI packageStatus.successItems
      errorItems       : Integer;    // items that failed — from CPI packageStatus.errorItems
      sentAt           : Timestamp;  // when HTTP POST to CPI was initiated
      receivedAt       : Timestamp;  // when CPI responded — diff = CPI processing time
      retryCount       : Integer     default 0;
      cpiMessageId     : String(40); // CPI iFlow message ID — for tracing in CPI monitor
}


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 4 — AUDIT LOG
// Covers B2B batch jobs (Webshop channel log entries go in admin-service schema)
// ───────────────────────────────────────────────────────────────────────────────

entity PricingLog : cuid, managed {
      job              : Association to PriceListJobs;      // which job
      pkg              : Association to PriceListPackages;  // which package (null = job-level entry)
      itemId           : String(40);    // MATNR — for item-level errors from CPI (null = package-level)
      action           : String(50);    // e.g. 'JOB_STARTED', 'PKG_SENT', 'VCP_ERROR', 'JOB_DONE'
      message          : String(500);
      severity         : String(10) @assert.range enum { INFO; WARN; ERROR; };
      loggedBy         : String(100);   // 'VCP_COCKPIT' (CAP) or 'CPI' (entries forwarded from CPI)
}
