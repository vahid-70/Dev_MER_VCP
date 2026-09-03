# VCP Cockpit — CAP Node.js Service

## Overview
B2B Price File generation service. Splits materials into sequential packages, sends each to SAP CPI, persists results, writes Final_Price_File.csv.

## Quick Start

```bash
# 1. Initial deploy (first time only):
npm run deploy

# 2. Start the CPI mock (in one terminal):
npm run mock-cpi

# 3. Start the CAP server (in another terminal):
npm start
```

## Commands

| Command | Purpose |
|---------|---------|
| `npm start` | Start CAP server (`cds-serve`) |
| `npm run watch` | Start with file watcher (`cds watch`) |
| `npm run deploy` | Deploy/migrate schema to SQLite |
| `npm run mock-cpi` | Start mock CPI iFlow on port 5005 |

## IMPORTANT: Deploy Rules
- Always use `npm run deploy` (= `cds deploy`) — never `cds deploy --to sqlite:...`
- `schema_evolution: auto` in `.cdsrc.json` means redeploy preserves runtime data
- The `cds_model` table in the DB tracks schema for safe delta migrations

## Seed Data for Testing
- salesOrg: `9114` to `9xxx`
- customerNo: `s-29909114`, `s-29909115` …
- Always use a valid seed salesOrg/customerNo when triggering jobs

## Project Layout

| File/Folder | Purpose |
|-------------|---------|
| `db/schema.cds` | Domain model: Jobs, Packages, Log |
| `db/data/` | Seed CSVs for Customers, Materials, Conditions |
| `db/vcp-local.db` | SQLite runtime DB (gitignored) |
| `srv/vcp-service.cds` | OData service definition |
| `srv/vcp-service.js` | Business logic + CPI integration |
| `srv/mock-cpi.js` | Mock CPI endpoint for local dev |

## Learn More
https://cap.cloud.sap
