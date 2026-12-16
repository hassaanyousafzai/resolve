#!/bin/bash
set -euo pipefail
unset RESOLVE_LIVE BROWSER_FIXTURE
export CHROME_CHANNEL="${CHROME_CHANNEL:-chrome}"
npm run db:local
docker compose --env-file .env.local exec -T postgres psql -U resolve -d resolve_test -Atc 'select version(),current_database()'
node --env-file=.env.local --input-type=module -e '
import {isolated} from "./tests/isolation.ts"
const db=new URL(isolated(process.env.TEST_DATABASE_URL))
if(db.port!==process.env.RESOLVE_DB_PORT)throw Error("Expected Docker database")
if(!process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim())throw Error("Full regression requires Gemini")
console.log("Model",process.env.GEMINI_MODEL)'
npm run lint
npm run typecheck
npm run build
npm test
npm run test:api -- --reporter=verbose
npm run test:e2e
RESOLVE_LIVE=1 npm run test:api -- --reporter=verbose
npm run test:e2e:live
