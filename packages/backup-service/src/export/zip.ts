import archiver from 'archiver';
import { createWriteStream } from 'node:fs';
import { exportEmlStream } from './mbox.js';
import { ManifestBuilder, MANIFEST_NAME, MANIFEST_HASH_NAME, manifestHashLine, sha256Hex } from './manifest.js';
import { prisma, membersFromJson } from '@coremail/storage';
import { createLogger } from '@coremail/core';

const log = createLogger('backup:zip');

/**
 * Creates a ZIP archive containing all messages as .eml files (original raw
 * octets), plus contacts and (9.5) contact groups as .vcf and calendars as .ics.
 * 9.3: the archive also holds `coremail-manifest.json` (exact folder names +
 * flags + 9.5 internal dates of every message, 9.5 member names of the groups),
 * which the restore uses to put everything back as it was.
 * `fileCount` counts every file except the manifest; `messageCount` only the mails.
 * 10.9.3: `mailboxId` (full backup) exports that mailbox; userId null = a
 * shared mailbox (mail only: it has no address book and no calendars).
 * 10.13: every entry's SHA-256 is in the manifest (messages: `sha256`, other
 * entries: `files`), the manifest's own hash in `coremail-manifest.sha256`, and an
 * admin export's case reference in the manifest (`opts.caseReference`).
 */
export async function exportZip(
  userId: string | null,
  folderIds: string[] | null,
  outPath: string,
  mailboxId?: string,
  opts: { caseReference?: string | null } = {},
): Promise<{ fileCount: number; messageCount: number; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const output = createWriteStream(outPath);
    const archive = archiver('zip', { zlib: { level: 6 } });

    let fileCount = 0;
    let messageCount = 0;

    output.on('close', () => {
      log.info({ userId, fileCount, messageCount, sizeBytes: archive.pointer() }, 'ZIP export complete');
      resolve({ fileCount, messageCount, sizeBytes: archive.pointer() });
    });
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);

    // Run async generator and append entries
    (async () => {
      const manifest = new ManifestBuilder(userId ?? '', new Date(), opts.caseReference ?? null);
      for await (const entry of exportEmlStream(userId, folderIds, mailboxId)) {
        const name = `mail/${entry.filename}`;
        archive.append(entry.content, { name });
        manifest.add(name, entry.folder, entry.flags, entry.date, entry.content.length, entry.internalDate, sha256Hex(entry.content));
        fileCount++;
        messageCount++;
      }

      // Address book as CardDAV serves it: contacts and (9.5) contact groups, each
      // its stored vCard in contacts/<id>.vcf (a group vCard is KIND:group or the
      // X-ADDRESSBOOKSERVER-KIND form); the manifest keeps the member names.
      const contacts = userId ? await prisma.contact.findMany({ where: { userId }, select: { id: true, vcardData: true } }) : [];
      for (const c of contacts) {
        if (c.vcardData) {
          archive.append(c.vcardData, { name: `contacts/${c.id}.vcf` });
          manifest.addFile(`contacts/${c.id}.vcf`, c.vcardData);
          fileCount++;
        }
      }
      const groups = userId ? await prisma.contactGroup.findMany({ where: { userId }, select: { id: true, vcardData: true, members: true } }) : [];
      for (const g of groups) {
        if (!g.vcardData) continue;
        const name = `contacts/${g.id}.vcf`;
        archive.append(g.vcardData, { name });
        manifest.addFile(name, g.vcardData);
        manifest.addContactGroup(name, membersFromJson(g.members));
        fileCount++;
      }

      // Add calendar events as iCal
      const calendars = userId ? await prisma.calendar.findMany({
        where: { userId },
        include: { events: { select: { id: true, icalData: true, summary: true } } },
      }) : [];
      for (const cal of calendars) {
        const calName = cal.name.replace(/[^a-z0-9]/gi, '_');
        for (const ev of cal.events) {
          if (ev.icalData) {
            archive.append(ev.icalData, { name: `calendar/${calName}/${ev.id}.ics` });
            manifest.addFile(`calendar/${calName}/${ev.id}.ics`, ev.icalData);
            fileCount++;
          }
        }
      }

      const manifestJson = JSON.stringify(manifest.build());
      archive.append(manifestJson, { name: MANIFEST_NAME });
      archive.append(manifestHashLine(manifestJson), { name: MANIFEST_HASH_NAME });
      await archive.finalize();
    })().catch(reject);
  });
}
