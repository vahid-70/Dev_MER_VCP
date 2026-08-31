using merck.vcp as db from '../db/schema';

service AdminService @(path: '/api/admin') {

  @requires: 'VCPAdmin'
  entity Customers    as projection on db.Customers;

  @requires: 'VCPAdmin'
  entity Materials    as projection on db.Materials;

  @requires: 'VCPAdmin'
  entity Conditions   as projection on db.PricingConditions;

  // Trigger a manual re-sync from S/4 (future integration point)
  @requires: 'VCPAdmin'
  action triggerSync(entity: String) returns { status: String; count: Integer; };
}