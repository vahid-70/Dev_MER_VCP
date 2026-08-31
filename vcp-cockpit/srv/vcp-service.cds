using merck.vcp as db from '../db/schema';

service VCPService @(path: '/api/vcp') {

  // ── Webshop-Facing: Price Request ────────────────────────────────────────
  
  @requires: 'WebshopSystem'
  action requestPricing(payload: LargeString) returns LargeString;
  //  ↑ receives the webshop JSON body, returns VCP response JSON

  // ── Readable views for Cockpit UI ────────────────────────────────────────
  
  @readonly
  @requires: ['VCPManager', 'VCPViewer']
  entity PricingRequests as projection on db.VCPRequests {
    *,
    customer.name          as customerName,
    customer.salesOrg      as salesOrg,
    items : redirected to PricingRequestItems,
    response : redirected to PricingResponses
  }
  excluding { requestPayload };   // don't expose raw payload in list

  @readonly
  entity PricingRequestItems as projection on db.VCPRequestItems


  @readonly
  entity PricingResponses as projection on db.VCPResponse;

  @readonly
  entity PricingResponseItems as projection on db.VCPResponseItems

  // ── Condition lookup (for debugging) ─────────────────────────────────────
  
  @readonly
  @requires: 'VCPManager'
  entity Conditions as projection on db.PricingConditions {
    *,
    customer.name     as customerName,
    material.description as materialDesc
  };

  // ── Log viewer ───────────────────────────────────────────────────────────
  
  @readonly
  @requires: ['VCPManager', 'VCPViewer']
  entity Log as projection on db.PricingLog {
    *, request.ID as requestID
  };
}