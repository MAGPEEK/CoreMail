import archiver from 'archiver';
import { createWriteStream } from 'node:fs';
import { exportEmlStream } from './mbox.js';
import { ManifestBuilder, MANIFEST_NAME, MANIFEST_HASH_NAME, manifestHashLine, sha256Hex } from './manifest.js';
import { prisma, membersFromJson, getObjectStore } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import type { Catalogue } from '../catalogue/index-file.js';
import { NOTEBOOKS_ENTRY } from '../restore/notes.js';
import { TASK_LISTS_ENTRY, TASK_FILES_PREFIX } from '../restore/tasks.js';

const log = createLogger('backup:zip');
const NOTE_PAGE = 200;

/**
 * Creates a ZIP archive containing all messages as .eml files (original raw
 * octets), plus contacts and (9.5) contact groups as .vcf, calendars as .ics and (10.20)
 * notebooks + notes as JSON (notes/notebooks.json, notes/<id>.json), task lists + tasks as
 * JSON (tasks/lists.json, tasks/<id>.json) with their attachment bytes (tasks/files/<sha256>).
 * 9.3: the archive also holds `coremail-manifest.json` (exact folder names +
 * flags + 9.5 internal dates of every message, 9.5 member names of the groups),
 * which the restore uses to put everything back as it was.
 * `fileCount` counts every file except the manifest; `messageCount` only the mails.
 * 10.9.3: `mailboxId` (full backup) exports that mailbox; userId null = a
 * shared mailbox (mail only: it has no address book and no calendars).
 * 10.13: every entry's SHA-256 is in the manifest (messages: `sha256`, other
 * entries: `files`), the manifest's own hash in `coremail-manifest.sha256`, and an
 * admin export's case reference in the manifest (`opts.caseReference`).
 * `catalogue` lists the messages for the index stored next to the archive.
 */
export async function exportZip(
  userId: string | null,
  folderIds: string[] | null,
  outPath: string,
  mailboxId?: string,
  opts: {
    caseReference?: string | null;
    /**
     * Incremental backup: the archive holds everything except mail and task attachment
     * bytes; each attachment is handed to `storeFile` (it goes into the deduplicated store).
     */
    pimOnly?: { storeFile(sha256: string, bytes: Buffer): Promise<void> };
  } = {},
): Promise<{ fileCount: number; messageCount: number; sizeBytes: number; catalogue: Catalogue }> {
  return new Promise((resolve, reject) => {
    // shortcut: held in memory like the manifest (about 1 KB per message), a spool file if mailboxes grow past ~1M messages
    const catalogue: Catalogue = { createdAt: new Date(), rows: [], skipped: 0 };
    const output = createWriteStream(outPath);
    const archive = archiver('zip', { zlib: { level: 6 } });

    let fileCount = 0;
    let messageCount = 0;

    output.on('close', () => {
      log.info({ userId, fileCount, messageCount, sizeBytes: archive.pointer() }, 'ZIP export complete');
      resolve({ fileCount, messageCount, sizeBytes: archive.pointer(), catalogue });
    });
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);

    // Run async generator and append entries
    (async () => {
      const manifest = new ManifestBuilder(userId ?? '', catalogue.createdAt, opts.caseReference ?? null);
      for await (const entry of opts.pimOnly ? [] : exportEmlStream(userId, folderIds, mailboxId, () => { catalogue.skipped++; })) {
        const name = `mail/${entry.filename}`;
        archive.append(entry.content, { name });
        const sha256 = sha256Hex(entry.content);
        manifest.add(name, entry.folder, entry.flags, entry.date, entry.content.length, entry.internalDate, sha256);
        catalogue.rows.push({
          ...entry.head, path: name, folder: entry.folder, flags: entry.flags, internalDate: entry.internalDate, date: entry.date,
          size: entry.content.length, sha256,
        });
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

      // 10.20: notebooks (notes/notebooks.json) and notes (notes/<id>.json, trash included),
      // read in pages so large rich-text bodies are not all held at once (restore/notes.ts)
      if (userId) {
        const books = await prisma.notebook.findMany({
          where: { userId },
          select: { id: true, name: true, color: true, parentId: true, sortOrder: true, isDefault: true },
        });
        // 10.23: shares as addresses (restored only for users of the target domain)
        const shares = books.length ? await prisma.notebookShare.findMany({
          where: { notebookId: { in: books.map((b) => b.id) } }, select: { notebookId: true, granteeId: true, permission: true },
        }) : [];
        const emails = new Map((shares.length ? await prisma.user.findMany({
          where: { id: { in: [...new Set(shares.map((sh) => sh.granteeId))] } }, select: { id: true, email: true },
        }) : []).map((u) => [u.id, u.email]));
        const booksJson = JSON.stringify(books.map((b) => ({
          ...b,
          shares: shares.filter((sh) => sh.notebookId === b.id && emails.has(sh.granteeId))
            .map((sh) => ({ email: emails.get(sh.granteeId)!, permission: sh.permission })),
        })));
        archive.append(booksJson, { name: NOTEBOOKS_ENTRY });
        manifest.addFile(NOTEBOOKS_ENTRY, booksJson);
        fileCount++;
        for (let after = ''; ;) {
          const page = await prisma.note.findMany({
            where: { userId, ...(after ? { id: { gt: after } } : {}) }, orderBy: { id: 'asc' }, take: NOTE_PAGE,
            select: {
              id: true, subject: true, body: true, bodyHtml: true, color: true, categories: true, notebookId: true,
              pinnedAt: true, deletedAt: true, createdAt: true, updatedAt: true,
            },
          });
          for (const n of page) {
            const json = JSON.stringify(n);
            archive.append(json, { name: `notes/${n.id}.json` });
            manifest.addFile(`notes/${n.id}.json`, json);
            fileCount++;
          }
          if (page.length < NOTE_PAGE) break;
          after = page[page.length - 1]!.id;
        }

        // task lists the user owns (tasks/lists.json, shares as addresses like notebooks), the
        // user's tasks (tasks/<id>.json, paged, attachment metadata inside) and the attachment
        // bytes once per content hash (tasks/files/<sha256>) — restore/tasks.ts
        const lists = await prisma.taskList.findMany({
          where: { userId },
          select: { id: true, name: true, color: true, icon: true, sortOrder: true, isDefault: true },
        });
        const listShares = lists.length ? await prisma.taskListShare.findMany({
          where: { listId: { in: lists.map((l) => l.id) } }, select: { listId: true, granteeId: true, permission: true },
        }) : [];
        const listEmails = new Map((listShares.length ? await prisma.user.findMany({
          where: { id: { in: [...new Set(listShares.map((sh) => sh.granteeId))] } }, select: { id: true, email: true },
        }) : []).map((u) => [u.id, u.email]));
        const listsJson = JSON.stringify(lists.map((l) => ({
          ...l,
          shares: listShares.filter((sh) => sh.listId === l.id && listEmails.has(sh.granteeId))
            .map((sh) => ({ email: listEmails.get(sh.granteeId)!, permission: sh.permission })),
        })));
        archive.append(listsJson, { name: TASK_LISTS_ENTRY });
        manifest.addFile(TASK_LISTS_ENTRY, listsJson);
        fileCount++;
        const filesDone = new Set<string>();
        for (let after = ''; ;) {
          const page = await prisma.task.findMany({
            where: { userId, ...(after ? { id: { gt: after } } : {}) }, orderBy: { id: 'asc' }, take: NOTE_PAGE,
            select: {
              id: true, uid: true, subject: true, body: true, bodyHtml: true, status: true, priority: true, dueDate: true,
              completedAt: true, reminder: true, reminderByMail: true, startDate: true, percentComplete: true, isPrivate: true,
              rrule: true, totalWorkMinutes: true, actualWorkMinutes: true, mileage: true, billingInfo: true, companies: true,
              listId: true, parentId: true, sortOrder: true, categories: true, myDayDate: true, createdAt: true, updatedAt: true,
            },
          });
          const files = page.length ? await prisma.taskAttachment.findMany({
            where: { userId, taskId: { in: page.map((t) => t.id) } }, orderBy: { createdAt: 'asc' },
            select: { taskId: true, filename: true, mimeType: true, size: true, sha256: true, storageKey: true },
          }) : [];
          for (const t of page) {
            const attachments = files.filter((a) => a.taskId === t.id);
            const json = JSON.stringify({
              ...t, attachments: attachments.map((a) => ({ filename: a.filename, mimeType: a.mimeType, size: a.size, sha256: a.sha256 })),
            });
            archive.append(json, { name: `tasks/${t.id}.json` });
            manifest.addFile(`tasks/${t.id}.json`, json);
            fileCount++;
            for (const a of attachments) {
              if (filesDone.has(a.sha256) || !/^[0-9a-f]{64}$/.test(a.sha256)) continue;
              filesDone.add(a.sha256);
              let bytes: Buffer;
              try {
                bytes = await getObjectStore().get(a.storageKey);
              } catch (err) {
                log.warn({ err, taskId: t.id }, 'Task attachment object missing — left out of the backup');
                continue;
              }
              if (opts.pimOnly) { await opts.pimOnly.storeFile(a.sha256, bytes); continue; }
              const name = `${TASK_FILES_PREFIX}${a.sha256}`;
              archive.append(bytes, { name });
              manifest.addFile(name, bytes);
              fileCount++;
            }
          }
          if (page.length < NOTE_PAGE) break;
          after = page[page.length - 1]!.id;
        }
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
