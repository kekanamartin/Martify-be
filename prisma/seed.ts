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
import { seedFirstAdmin } from '../src/seed/admin';

const prisma = new PrismaClient();

async function main() {
  await seedReference(prisma);
  // Hosted sites: one first Super Admin from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD (given when the command is run, never stored).
  const admin = await seedFirstAdmin(prisma);
  if (admin.created) console.log(`First admin created: ${admin.email} (sign in, then choose a new password).`);
  // Which site this is: development (default), staging or production (see APP_ENV in .env.example).
  const appEnv = process.env.APP_ENV ?? (process.env.NODE_ENV === 'production' ? 'production' : 'development');
  // Demo data: on a developer's computer unless SEED_DEMO=false. On staging only when SEED_DEMO=true AND the demo accounts get their
  // own password (SEED_DEMO_PASSWORD), because the built-in demo password is public. Never on production.
  let demo = appEnv === 'development' ? process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO !== 'false' : appEnv === 'staging' && process.env.SEED_DEMO === 'true';
  if (demo && appEnv === 'staging') {
    const pw = process.env.SEED_DEMO_PASSWORD ?? '';
    if (pw.length < 12 || pw === 'Martify#Test2026') throw new Error('Demo data on staging needs SEED_DEMO_PASSWORD (at least 12 characters, not the built-in demo password).');
  }
  if (appEnv === 'production' && process.env.SEED_DEMO === 'true') throw new Error('SEED_DEMO=true is not allowed when APP_ENV=production.');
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
