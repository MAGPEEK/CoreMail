/**
 * Free/busy of one user as the caller may see it (REST free/busy and the
 * scheduling assistant). 10.12: the logic lives in @coremail/storage
 * (`free-busy.ts`), shared with the desktop-client availability endpoint.
 */
export { busyForUser, freeBusyDirectory, MAX_BUSY_BLOCKS, type BusySlot, type UserBusy } from '@coremail/storage';
