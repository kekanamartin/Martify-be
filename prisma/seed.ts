/**
 * npm run db:seed
 *
 * Always loads roles, permissions, commercial settings, the nine provincial
 * warehouses and the starting categories. Demo users, vendors and products are
 * loaded too unless NODE_ENV=production or SEED_DEMO=false.
 */
import { PrismaClient } from '@prisma/client';
import { seedDemo, seedReference } from '../src/seed';
import { seedLogisticsSample } from '../src/seed/logistics';
import { backfillLedger } from '../src/modules/finance/backfill';
import { relabelCommissionEntries } from '../src/modules/finance/commissions';
import { rebuildSettlementBreakdowns } from '../src/modules/finance/settlements';
import { seedFinanceSample } from '../src/seed/finance';

const prisma = new PrismaClient();

async function main() {
  await seedReference(prisma);
  const demo = process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO !== 'false';
  if (demo) await seedDemo(prisma);
  // Sample parcels (one waiting at a Retail Point with code 123456) for a developer's screen; never loaded into the test database.
  if (demo && process.env.NODE_ENV !== 'test') await seedLogisticsSample(prisma);
  // Module 4A: orders paid before the ledger existed get their ledger entries (every environment, safe to repeat).
  if (process.env.NODE_ENV !== 'test') await backfillLedger(prisma);
  if (demo && process.env.NODE_ENV !== 'test') await seedFinanceSample(prisma);
  // Module 4B: settlements made earlier get the readable breakdown (gross, commission, refunds). Payout amounts are not changed.
  if (process.env.NODE_ENV !== 'test') { await relabelCommissionEntries(); await rebuildSettlementBreakdowns(); }
  console.log(`Seed finished (${demo ? 'reference + demo data' : 'reference data only'}).`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
