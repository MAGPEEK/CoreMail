import { PrismaClient } from '@prisma/client';
import { createLogger } from '@coremail/core/logger';
import { installChangeScope, setFolderCounterRefresher } from '../realtime/change-scope.js';
import { recountFolders } from '../folder-counters.js';

const log = createLogger('prisma');

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

function createPrismaClient(): PrismaClient {
  return new PrismaClient({
    // the default of 5 s ends a move of some hundred messages when each write waits for the standby
    transactionOptions: { timeout: 60_000 },
    log: [
      { level: 'error', emit: 'event' },
      { level: 'warn', emit: 'event' },
    ],
  });
}

// a client handed in before the first import is a test fake (no SQL) — see the counter refresher below
const providedClient = globalThis.__prisma !== undefined;

// Singleton — reuse in development (hot reload), create fresh in production
export const prisma: PrismaClient =
  globalThis.__prisma ?? createPrismaClient();

if (process.env['NODE_ENV'] !== 'production') {
  globalThis.__prisma = prisma;
}

// 9.4: interactive transactions publish their mailbox changes after the commit.
installChangeScope(prisma);
// 10.9.10: the touched folders' counters are recounted after every commit
if (!providedClient) {
  setFolderCounterRefresher((ids) => recountFolders(prisma, ids)
    .catch((err: unknown) => log.warn({ err }, 'Folder counters not recounted — the next change or restart repairs them')));
}

prisma.$on('error' as never, (e: unknown) => log.error(e, 'Prisma error'));
prisma.$on('warn' as never, (e: unknown) => log.warn(e, 'Prisma warning'));

export async function connectDatabase(): Promise<void> {
  await prisma.$connect();
  log.info('Database connected');
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  log.info('Database disconnected');
}
