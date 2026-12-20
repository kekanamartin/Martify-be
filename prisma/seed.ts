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

const prisma = new PrismaClient();

async function main() {
  await seedReference(prisma);
  const demo = process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO !== 'false';
  if (demo) await seedDemo(prisma);
  // Sample parcels (one waiting at a Retail Point with code 123456) for a developer's screen; never loaded into the test database.
  if (demo && process.env.NODE_ENV !== 'test') await seedLogisticsSample(prisma);
  console.log(`Seed finished (${demo ? 'reference + demo data' : 'reference data only'}).`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
