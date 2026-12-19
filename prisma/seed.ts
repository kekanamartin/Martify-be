/**
 * npm run db:seed
 *
 * Always loads roles, permissions, commercial settings, the nine provincial
 * warehouses and the starting categories. Demo users, vendors and products are
 * loaded too unless NODE_ENV=production or SEED_DEMO=false.
 */
import { PrismaClient } from '@prisma/client';
import { seedDemo, seedReference } from '../src/seed';

const prisma = new PrismaClient();

async function main() {
  await seedReference(prisma);
  const demo = process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO !== 'false';
  if (demo) await seedDemo(prisma);
  console.log(`Seed finished (${demo ? 'reference + demo data' : 'reference data only'}).`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
