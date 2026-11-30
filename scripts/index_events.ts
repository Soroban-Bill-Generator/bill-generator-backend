import 'dotenv/config';
import { eventIndexerService } from '../src/modules/onchain/event-indexer.service.js';
import { prisma } from '../src/db/prisma.js';

/**
 * One-shot Soroban event indexer run. Use for cron jobs or to seed the durable
 * event store after a deployment; the API also runs this on an interval.
 */
async function main() {
  const stored = await eventIndexerService.pollOnce();
  console.log(`Indexed ${stored} Soroban invoice event(s).`);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('[INDEXER FAILED]', err);
  await prisma.$disconnect();
  process.exit(1);
});
