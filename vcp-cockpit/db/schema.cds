// ═══════════════════════════════════════════════════════════════════════════════
// VCP COCKPIT — CDS Data Model
// Project  : Merck B2B Price File & Webshop Integration
// Doc Ref  : ALPINO_VCP_DESIGN_V11.docx
// Namespace: merck.vcp
//
// Data flow:
//   S/4HANA R3  ──SLT──▶  HANA DB (tables)
//   HANA DB     ──CVs──▶  Calculation Views (Customer_01, Material_01, ...)
//   CVs         ──CAP──▶  Wrapper API (this service) assembles KOMK/KOMP
//   Wrapper     ──CPI──▶  VCP Stateless Pricing API (≤100 items/call)
//
// SLT field transformations applied at replication:
//   MATNR  : CHAR(18)    → NVARCHAR(40)   (must be consistent across ALL tables)
//   Dates  : DATS(8)     → DATE           ("00000000" → NULL, "99991231" → max)
//   Amounts: CURR(11,2)  → DECIMAL(15,2)  (never cast to FLOAT)
//   VAKEY  : CHAR(100)   → NVARCHAR(200)  (condition key – MATNR adds +22 chars)
// ═══════════════════════════════════════════════════════════════════════════════

namespace merck.vcp;
using { cuid, managed } from '@sap/cds/common';


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 1 — MASTER DATA
// Replicated from S/4HANA R3 via SLT. Natural keys preserved from source system.
// DO NOT use cuid here — SLT replication uses S/4 primary keys for update/delete.
// ───────────────────────────────────────────────────────────────────────────────

// Customer master — primary source for KOMK header attributes in VCP call
// HANA CV: Customer_01  |  Primary Table: KNVV  |  Base: KNA1, KNVP, KNVH, KNVI, KNKK, KNMT
entity Customers : managed {
  key customerNo      : String(10);          // KNA1-KUNNR        | KOMK-KUNNR
      name            : String(100);         // KNA1-NAME1

  // ── Sales Area (KNVV) ─────────────────────────────────────────────────────
      salesOrg        : String(4);           // VKORG             | KOMK-VKORG
      distributionCh  : String(2);           // VTWEG             | KOMK-VTWEG ⚠ MANDATORY before MVKE join
      division        : String(2);           // SPART             | KOMK-SPART
      currency        : String(3);           // WAERS             | docCurrency in API
      pricingGroup    : String(2);           // KONDA             | KOMK-KONDA
      customerGroup   : String(2);           // KDGRP             | KOMK-KDGRP
      priceListType   : String(2);           // PLTYP             | KOMK-PLTYP
      incoterms1      : String(3);           // INCO1             | KOMK-INCO1
      salesGroup      : String(3);           // VKGRP             | KOMK-VKGRP
      taxCode         : String(2);           // MWSKZ             | KOMK-MWSKZ
      taxClass1       : String(1);           // TAXK1             | KOMK-TAXK1 (overridden by KNVI.TAXKD cross-border)
      custPricingProc : String(1);           // KALKS             | input for Pricing_Determination CV (→ T683V)
      shippingCond    : String(2);           // VSBED             | input for Route_Determination CV (→ TROLZ)

  // ── General Data (KNA1) ───────────────────────────────────────────────────
      country         : String(3);           // LAND1             | KOMK-LAND1
      region          : String(3);           // REGIO             | KOMK-REGIO
      custClassGrp2   : String(2);           // KDKG2             | KOMK-KDKG2

  // ── Customer Hierarchy (KNVH, date-valid) ────────────────────────────────
      hierNode1       : String(10);          // HIENR01           | KOMK-HIENR01
      hierNode2       : String(10);          // HIENR02           | KOMK-HIENR02
      hierNode3       : String(10);          // HIENR03           | KOMK-HIENR03
      hierNode4       : String(10);          // HIENR04           | KOMK-HIENR04
      hierNode5       : String(10);          // HIENR05           | KOMK-HIENR05

  // ── Ship-To Partner (KNVP, PARVW='SH') ───────────────────────────────────
      shipToNo        : String(10);          // KNVP-KUNN2        | KOMK-KUNWE / KOMP-ZZKUNWE

  // ── Departure Country — via Route_Determination (TVST) ───────────────────
      departureCountry : String(3);          // TVST-LAND1 (via MVKE.ZZVSTEL) | KOMK-ALAND

  // ── Custom Z-Fields (KNVV) ────────────────────────────────────────────────
      custGrp1        : String(3);           // ZZKVGR1           | KOMK-ZZKVGR1
      custGrp2        : String(3);           // ZZKVGR2           | KOMK-ZZKVGR2
      orderChannelType : String(4);          // ZZBSARK           | KOMK-ZZBSARK
}


// Material master — primary source for KOMP item attributes and B2B output fields
// HANA CV: Material_01 (VCP attrs) + Material_02 (B2B enrichment, runs in parallel)
// Primary Tables: MVKE (Material_01) | MARA (Material_02)
// ⚠ VTWEG from Customer_01 is REQUIRED before querying Material_01 (MVKE base key)
entity Materials : managed {
  key materialNo        : String(40);        // MATNR (extended NVARCHAR(40) via SLT)
      description       : localized String(100); // MAKT-MAKTX    | B2B output
      descriptionLong   : localized String(300); // MAKT-MAKTG    | B2B output

  // ── Sales Data (MVKE) — KOMP attributes ───────────────────────────────────
      division          : String(2);         // MVKE-SPART        | KOMP-SPART
      pricingRefMat     : String(40);        // MVKE-PMATN        | KOMP-PMATN
      matPricingGroup   : String(2);         // MVKE-KONDM        | KOMP-KONDM
      rebateGroup       : String(2);         // MVKE-BONUS        | KOMP-BONUS
      variantCond       : String(10);        // MVKE-VARCOND      | KOMP-VARCOND
      crossDistStatus   : String(2);         // MVKE-VMSTA        | B2B output
      matGrp1           : String(3);         // MVKE-MVGR1        | KOMP-ZZMVGR1
      matGrp3           : String(3);         // MVKE-MVGR2/3      | KOMP-ZZMVGR3

  // ── General Material Data (MARA) — KOMP + B2B output ─────────────────────
      materialType      : String(4);         // MTART             | UI filter
      materialGroup     : String(9);         // MATKL             | general grouping
      baseUnit          : String(3);         // MEINS             | quantity.unit in API
      productHierarchy  : String(18);        // PRODH             | KOMP-PRODH1/2/3 (substr 5/10/18)
      taxCategory       : String(1);         // MSTAE cross-plant status used for tax
      matStatus         : String(2);         // MSTAE             | UI filter + B2B output
      itemCatGrp        : String(4);         // MTPOS_MARA        | B2B output (used in Chemical Indicator logic)
      freightGroup      : String(8);         // MFRGR             | KOMP-MFRGR + B2B output
      transportGroup    : String(4);         // TRAGR             | KOMP-ZZTRAGR (input to Route_Determination)
      grossWeight       : Decimal(13,3);     // BRGEW             | B2B output
      netWeight         : Decimal(13,3);     // NTGEW             | B2B output
      weightUnit        : String(3);         // GEWEI             | B2B output
      volume            : Decimal(13,3);     // VOLUM             | B2B output
      volumeUnit        : String(3);         // VOLEH             | B2B output
      brand             : String(3);         // BRAND_ID          | B2B output
      envRelevant       : String(1);         // KZUMW             | B2B output
      industryStdDesc   : String(18);        // NORMT             | B2B output
      chemCategory      : String(18);        // ZZOLDPRODH        | B2B output (Chemical Category)
      priceBandCat      : String(2);         // TWPT              | B2B output
      hazardous         : String(1);         // STOFF             | B2B output
      oldMatNo          : String(40);        // BISMT (NVARCHAR(40) via SLT) | B2B output ⚠ must match MATNR length
      tempCondition     : String(1);         // TEMPB             | B2B output

  // ── Custom Z-Fields (MARA) — KOMP attributes ─────────────────────────────
      sbu               : String(10);        // ZZMAT_SBU         | KOMP-ZZMAT_SBU + B2B output
      newProdHier4      : String(18);        // ZZPRODH4          | KOMP-ZZPRODH4 (UI filter + output)
      newProdHier5      : String(18);        // ZZPRODH5          | KOMP-ZZPRODH5
      oldProdHier1      : String(18);        // ZZOLDPH1          | KOMP-ZZOLDPH1
      oldProdHier2      : String(18);        // ZZOLDPH2          | KOMP-ZZOLDPH2 (UI filter + output)
      oldProdHier3      : String(18);        // ZZOLDPH3          | KOMP-ZZOLDPH3
      matGrpPharma1     : String(10);        // ZZMAT_GPH1        | KOMP-ZZMAT_GPH1
      matGrpPharma2     : String(10);        // ZZMAT_GPH2        | KOMP-ZZMAT_GPH2
      matGrpPharma3     : String(10);        // ZZMAT_GPH3        | KOMP-ZZMAT_GPH3
      matGrpPharma4     : String(10);        // ZZMAT_GPH4        | KOMP-ZZMAT_GPH4
      zzZone            : String(2);         // ZZZONE            | KOMP-ZZZONE
      semInd            : String(1);         // ZSEM_IND          | KOMP-ZSEM_IND
      priceInd          : String(1);         // ZPRICE_IND        | KOMP-ZPRICE_IND
      promo1            : String(10);        // ZZPROMO1          | KOMP-ZZPROMO1
      voucher1          : String(10);        // ZZVOUCHER1        | KOMP-ZZVOUCHER1
      carrier           : String(10);        // ZZCARRIER         | KOMP-ZZCARRIER

  // ── Plant Data (MARC) — KOMP + B2B output ─────────────────────────────────
  // Note: Plant resolved via COALESCE(KNMT.WERKS, MVKE.DWERK) in Material_01 CV
      shippingPoint     : String(4);         // ZZVSTEL (custom)  | KOMP-ZZVSTEL (input to Route_Determination)
      tariffCode        : String(17);        // STAWN             | B2B output (Tariff/Commodity Code)
      casNumber         : String(15);        // CASNR             | B2B output
      loadingGroup      : String(4);         // LADGR             | B2B output
      matStatusPlant    : String(2);         // MARC-MMSTA        | UI filter (Material Status at plant)
}


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 2 — PRICING CONDITIONS
// Replicated from S/4HANA: KONH, KONP, KONM, KONW + all A* tables
// ⚠ Design flag: UUID key is practical for local dev but problematic for direct
//   SLT replication (SLT uses S/4 natural key for upsert).
//   Phase 2 option: replace UUID with composite S/4 condition key.
// ───────────────────────────────────────────────────────────────────────────────

entity PricingConditions : managed {
  key ID              : UUID        @cds.on.insert: $uuid;  // Auto-generated on INSERT
      conditionType   : String(4);  // KSCHL (e.g. ZR02, ZR00, ZRCU, ZMAT, ZMPH, ZMPG, RA01)
      salesOrg        : String(4);  // VKORG
      distributionCh  : String(2);  // VTWEG
      customer        : Association to Customers;
      material        : Association to Materials;
      validFrom       : Date;       // DATAB (from DATS → DATE via SLT)
      validTo         : Date;       // DATBI (from DATS → DATE via SLT)
      amount          : Decimal(15,2); // KBETR — never FLOAT (see TCURX for currency decimals)
      currency        : String(3);  // WAERS
      scaleBasis      : String(3)   @assert.range enum { C; D; }; // C=Qty, D=Value
      conditionUnit   : String(3);  // KMEIN
      isDeleted       : Boolean     default false;
}


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 3 — VCP REQUEST / RESPONSE  (Real-time Webshop channel)
// Triggered per page: SRP, PDP, CART  |  WRICEF: I-004
// ───────────────────────────────────────────────────────────────────────────────

// Webshop pricing request — one record per page interaction
entity VCPRequests : cuid, managed {
      requestDate     : DateTime;
      customer        : Association to Customers;
      status          : String(20) @assert.range enum {
                          RECEIVED; PROCESSING; COMPLETED; ERROR;
                        };
      source          : String(20) @assert.range enum {
                          WEBSHOP; MANUAL; BATCH;
                        } default 'WEBSHOP';
      requestPayload  : LargeString;   // raw JSON from webshop (audit trail)
      items           : Composition of many VCPRequestItems on items.request = $self;
      response        : Composition of one VCPResponse on response.request = $self;
}

entity VCPRequestItems : cuid, managed {
      request         : Association to VCPRequests;
      lineItem        : Integer;
      material        : Association to Materials;
      quantity        : Decimal(13,3);
      unit            : String(3);
      requestedPrice  : Decimal(15,2); // price sent by webshop (for comparison)
      currency        : String(3);
}

// VCP response — shaped per webshop channel
// Full VCP response spec: https://api.sap.com/api/PricingService/resource/Stateless_Pricing
entity VCPResponse : cuid, managed {
      request         : Association to VCPRequests;
      responseDate    : DateTime;
      totalNetValue   : Decimal(15,2);
      currency        : String(3);
      validUntil      : Date;
      items           : Composition of many VCPResponseItems on items.response = $self;
}

entity VCPResponseItems : cuid, managed {
      response        : Association to VCPResponse;
      lineItem        : Integer;
      material        : Association to Materials;
      quantity        : Decimal(13,3);
      unit            : String(3);
      netPrice        : Decimal(15,2); // ZR00 per unit
      discount        : Decimal(5,2);  // discount % applied
      conditionType   : String(4);     // winning condition (e.g. ZR02, ZRCU)
      scaleApplied    : Boolean        default false;
      currency        : String(3);
}


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 4 — BATCH PRICE LIST GENERATION  (B2B Price File channel)
// Doc ref: ALPINO_VCP_DESIGN_V11.docx §3.4.2 VCP Call Batch Job Orchestration
//
// Architecture (corrected):
//   Cockpit (CAP) builds ONE Batch from HANA CV results           → Steps 1-2
//   CPI receives Batch, splits into Chunks of ≤100 items          → Steps 3-4
//   CPI calls VCP Stateless Pricing API per Chunk                 → Step 5
//   CPI maps response, enriches with Material_02, collects Chunks → Steps 6-9
//   Cockpit receives priced Batch, writes CSV, closes job         → Steps 10-12
//
// ⚠ VCP Stateless Pricing API hard limit: 100 items per call
//   Chunking is owned by CPI — NOT by this CAP service
// ───────────────────────────────────────────────────────────────────────────────

entity PriceListJobs : cuid, managed {
  // ── Status ────────────────────────────────────────────────────────────────
      status          : String(20) @assert.range enum {
                          PENDING;    // job created, waiting to start
                          RUNNING;    // querying CVs + sending to CPI
                          DONE;       // CSV written and ready
                          FAILED;     // error — see errorMessage
                        };

  // ── Input Parameters (from UI — §3.4.2.1 VCP Cockpit UI Input Parameters)
      salesOrg        : String(4)    @mandatory;   // VKORG — mandatory, single
      customerNo      : String(10)   @mandatory;   // KNA1-KUNNR — mandatory, range start
      customerNoTo    : String(10);                // KNA1-KUNNR — range end
      validDate       : Date         @mandatory;   // DATAB — effective date for pricing

      // Optional filters (ranges passed from UI)
      materialNo      : String(40);                // MARA-MATNR range
      materialNoTo    : String(40);
      materialType    : String(4);                 // MARA-MTART range
      matPricingGroup : String(2);                 // MVKE-KONDM range
      materialGroup3  : String(18);                // MARA-PRODH3 range
      oldProdHier     : String(18);                // MARA-ZZOLDPH2 range
      newProdHier     : String(18);                // MARA-ZZPRODH4 range
      division        : String(2);                 // MVKE-SPART — single
      deliveringPlant : String(4);                 // KNMT-WERKS / MVKE-DWERK range
      matStatus       : String(2);                 // MARA-MSTAE range
      includeTax      : Boolean      default false; // trigger Tax_Determination CV

  // ── Progress tracking ─────────────────────────────────────────────────────
      totalRecords    : Integer;                   // total materials found in CV query
      totalPackages   : Integer;                   // number of CPI batch calls (usually 1)
      processedPkgs   : Integer      default 0;    // CPI batches completed

  // ── Output ────────────────────────────────────────────────────────────────
      csvData         : LargeBinary;               // final CSV file (LargeBinary for HANA BLOB)
                                                   // TODO Phase 2: replace with BTP Object Store path
      errorMessage    : String(1000);              // populated on FAILED status

  // ── Package detail (one record per CPI batch call) ────────────────────────
      packages        : Composition of many PriceListPackages on packages.job = $self;
}

// Tracks each CPI batch call — for monitoring and retry
// No managed aspect needed: lifecycle is fully controlled by _processJob
entity PriceListPackages : cuid {
      job             : Association to PriceListJobs;
      packageIndex    : Integer      @mandatory;   // sequence: 1, 2, ... N
      status          : String(20)   @assert.range enum {
                          PENDING; SENT; RECEIVED; FAILED;
                        };
      recordCount     : Integer;                   // materials in this batch
      sentAt          : Timestamp;                 // when POST to CPI was initiated
      receivedAt      : Timestamp;                 // when CPI responded (diff = CPI latency)
      retryCount      : Integer      default 0;    // number of retries attempted
}


// ───────────────────────────────────────────────────────────────────────────────
// SECTION 5 — AUDIT LOG
// Covers both real-time Webshop requests and batch B2B price file jobs
// ───────────────────────────────────────────────────────────────────────────────

entity PricingLog : cuid, managed {
      // Associate to either a VCPRequest OR a PriceListJob (one will be null)
      request         : Association to VCPRequests;
      job             : Association to PriceListJobs; // null for webshop logs
      action          : String(50);
      message         : String(500);
      severity        : String(10) @assert.range enum { INFO; WARN; ERROR; };
      loggedBy        : String(100);
}
