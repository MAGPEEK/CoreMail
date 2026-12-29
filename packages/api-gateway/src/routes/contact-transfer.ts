/**
 * .vcf import and export under /api/v1/contacts. Mounted inside contactsRouter: authentication,
 * the contacts module switch and the one `contacts` announcement per import apply.
 */
import { randomUUID } from 'node:crypto';
import { Router, type Router as RouterType, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { createLogger } from '@coremail/core';
import { parseVcard } from '@coremail/core/vcard';
import {
  prisma, GAL_VISIBLE_WHERE, GROUP_NESTING_LIMIT, SNIFF_BYTES, applyContactCard, contactCardFromRow, createContactRow, downloadBuffer,
  effectiveWebmailPolicy, membersFromJson, resolveCards, sameContactCard, setVcardPhoto, setVcardText, updateContactRow, vcardPhoto, vcardUidKey,
  type ContactGroupMember, type ContactRowFlat,
} from '@coremail/storage';
import { protocolSubject } from '../middleware/auth.js';
import { attachmentVerdict, contentDisposition } from '../lib/attachment-download.js';
import { findReadableAttachment } from '../lib/mailbox-access.js';
import { imageUploadBody } from '../lib/profile-photo/upload-body.js';
import { addressRow, exportContacts, vcardFileName } from '../lib/vcard-export.js';
import {
  ContactIndex, INDEX_SELECT, VCF_MAX_BYTES, VCF_MAX_CARDS, knownFromRow, mergeContactCard, parseVcf, type ImportCard, type ParsedVcf,
} from '../lib/vcard-import.js';

export const contactTransferRouter: RouterType = Router();
const log = createLogger('api:contacts-vcf');

// ─── Import ──────────────────────────────────────────────────────────────────

const TOO_LARGE = 'Datei zu groß (max. 10 MB)';
const upload = imageUploadBody({ maxBytes: VCF_MAX_BYTES, field: 'file', tooLargeMessage: TOO_LARGE });
/** The file itself (multipart `file` or raw), or JSON { attachmentId }. */
const importBody = (req: Request, res: Response, next: NextFunction): void => {
  if (req.is('application/json')) next(); else upload(req, res, next);
};
const AttachmentSchema = z.object({ attachmentId: z.string().min(1).max(100) });

/** The cards of the request; null = the answer is sent. */
async function cardsOf(req: Request, res: Response): Promise<ParsedVcf | null> {
  let file = req.body as Buffer;
  if (!Buffer.isBuffer(file)) {
    const parsed = AttachmentSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return null; }
    // an attachment the user may read, as the download (own, shared and delegated mailboxes)
    const att = await findReadableAttachment(parsed.data.attachmentId, req.apiUser!.userId);
    if (!att?.storagePath) { res.status(404).json({ error: 'Anhang nicht gefunden' }); return null; }
    if (att.size > VCF_MAX_BYTES) { res.status(413).json({ error: TOO_LARGE }); return null; }
    file = await downloadBuffer(att.storagePath);
    if (file.length > VCF_MAX_BYTES) { res.status(413).json({ error: TOO_LARGE }); return null; }
    const policy = (await effectiveWebmailPolicy(protocolSubject(req.apiUser!))).content;
    const verdict = attachmentVerdict(att, file.subarray(0, SNIFF_BYTES), policy);
    if (verdict.kind === 'blocked') {
      res.status(403).json({ error: 'Dieser Dateityp ist gesperrt', code: 'ATTACHMENT_BLOCKED', extension: verdict.extension });
      return null;
    }
  }
  const vcf = parseVcf(file);
  if (vcf === null) { res.status(400).json({ error: 'Keine gültige vCard-Datei' }); return null; }
  if (vcf === 'too-large') { res.status(413).json({ error: `Zu viele Kontakte (max. ${VCF_MAX_CARDS} pro Import)` }); return null; }
  return vcf;
}

async function loadIndex(userId: string): Promise<ContactIndex> {
  const [rows, unindexed, groups] = await Promise.all([
    prisma.contact.findMany({ where: { userId }, select: INDEX_SELECT }),
    // rows the 9.5 backfill has not reached: their UID is only in the vCard
    prisma.contact.findMany({ where: { userId, uid: '' }, select: { id: true, vcardData: true } }),
    prisma.contactGroup.findMany({ where: { userId }, select: { uid: true } }),
  ]);
  const uids = new Map(unindexed.map((r) => [r.id, vcardUidKey(r.vcardData)]));
  const index = new ContactIndex();
  for (const r of rows) index.add(r.id, r.uid || (uids.get(r.id) ?? ''), knownFromRow(r));
  for (const g of groups) if (g.uid) index.uids.add(g.uid);
  return index;
}

// POST /api/v1/contacts/import/preview — what an import would bring; writes nothing
contactTransferRouter.post('/import/preview', importBody, async (req: Request, res: Response) => {
  const vcf = await cardsOf(req, res);
  if (!vcf) return;
  const index = await loadIndex(req.apiUser!.userId);
  const cards = vcf.cards.map(({ card, uid }) => {
    const duplicate = index.find(uid, card) !== null;
    index.add('', uid, card); // the same person twice in one file
    return {
      name: card.displayName, company: card.company.slice(0, 200), duplicate,
      emails: card.emails.slice(0, 5).map((e) => e.value.slice(0, 254)), phones: card.phones.slice(0, 5).map((p) => p.value.slice(0, 100)),
    };
  });
  res.json({ cards, unreadable: vcf.unreadable, groups: vcf.groups });
});

/** Adds what the stored contact lacks. False when it already has everything. */
async function updateFromCard(userId: string, id: string, source: ImportCard, index: ContactIndex): Promise<boolean> {
  const row = await prisma.contact.findFirst({ where: { id, userId } });
  if (!row) throw new Error('contact deleted during the import');
  const own = contactCardFromRow(row);
  const card = mergeContactCard(own, source.card);
  const photo = parseVcard(row.vcardData)?.properties.some((p) => p.name === 'PHOTO') ? null : vcardPhoto(source.vcard);
  if (sameContactCard(own, card) && !photo) return false;
  const vcard = applyContactCard(row.vcardData, card);
  await updateContactRow(id, photo ? setVcardPhoto(vcard, photo) : vcard);
  index.add(id, '', card);
  return true;
}

// POST /api/v1/contacts/import?duplicates=update|create — `update` adds missing values to a contact
// the user already has (same UID, address, or name and number), `create` stores a second one.
contactTransferRouter.post('/import', importBody, async (req: Request, res: Response) => {
  const mode = req.query['duplicates'];
  if (mode !== 'update' && mode !== 'create') { res.status(400).json({ error: 'Invalid request', field: 'duplicates' }); return; }
  const vcf = await cardsOf(req, res);
  if (!vcf) return;
  const userId = req.apiUser!.userId;
  const index = await loadIndex(userId);
  const result = { created: 0, updated: 0, unchanged: 0, unreadable: vcf.unreadable, failed: 0, groups: vcf.groups };
  for (const source of vcf.cards) {
    try {
      const existing = mode === 'update' ? index.find(source.uid, source.card) : null;
      if (existing) {
        if (await updateFromCard(userId, existing, source, index)) result.updated++; else result.unchanged++;
        continue;
      }
      let vcard = applyContactCard(source.vcard, source.card);
      if (index.uids.has(source.uid) || source.uid.length > 500) vcard = setVcardText(vcard, 'UID', `urn:uuid:${randomUUID()}`);
      const row = await createContactRow(userId, vcard);
      index.add(row.id, vcardUidKey(vcard), source.card);
      result.created++;
    } catch (err) {
      log.warn({ err }, 'vCard import: contact not stored');
      result.failed++;
    }
  }
  res.json(result);
});

// ─── Export ──────────────────────────────────────────────────────────────────

function sendVcf(res: Response, name: string, rows: readonly ContactRowFlat[]): void {
  res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition('attachment', vcardFileName(name)));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(exportContacts(rows));
}

// GET /api/v1/contacts/gal/:id/vcf — an address list entry (id `user-<id>`), as visible there
contactTransferRouter.get('/gal/:id/vcf', async (req: Request, res: Response) => {
  const caller = await prisma.user.findUnique({ where: { id: req.apiUser!.userId }, select: { domainId: true } });
  const user = !caller?.domainId ? null : await prisma.user.findFirst({
    where: { id: String(req.params['id']).replace(/^user-/, ''), domainId: caller.domainId, active: true, ...GAL_VISIBLE_WHERE },
    select: { email: true, displayName: true },
  });
  if (!user) { res.status(404).json({ error: 'Contact not found' }); return; }
  sendVcf(res, user.displayName ?? user.email, [addressRow(user.displayName ?? '', user.email)]);
});

// GET /api/v1/contacts/groups/:id/vcf — the members of a list (nested lists included) as one file
contactTransferRouter.get('/groups/:id/vcf', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const group = await prisma.contactGroup.findFirst({ where: { id: String(req.params['id']), userId }, select: { name: true, members: true } });
  if (!group) { res.status(404).json({ error: 'Contact group not found' }); return; }
  const ids = new Set<string>();
  const addresses = new Map<string, ContactRowFlat>();
  const seen = new Set<string>();
  let pending: ContactGroupMember[] = membersFromJson(group.members);
  for (let depth = 0; depth <= GROUP_NESTING_LIMIT && pending.length > 0; depth++) {
    const uids: string[] = [];
    for (const m of pending) {
      if (m.kind === 'address') { if (!addresses.has(m.address.toLowerCase())) addresses.set(m.address.toLowerCase(), addressRow(m.name, m.address)); }
      else if (!seen.has(m.uid)) { seen.add(m.uid); uids.push(m.uid); }
    }
    pending = [];
    for (const c of (await resolveCards(userId, uids)).values()) {
      if (c.kind === 'contact') ids.add(c.id); else pending.push(...c.members);
    }
  }
  const contacts = await prisma.contact.findMany({ where: { userId, id: { in: [...ids] } }, orderBy: { displayName: 'asc' } });
  const rows = [...contacts, ...addresses.values()];
  if (rows.length === 0) { res.status(404).json({ error: 'Die Kontaktliste ist leer' }); return; }
  sendVcf(res, group.name, rows);
});

// GET /api/v1/contacts/:id/vcf
contactTransferRouter.get('/:id/vcf', async (req: Request, res: Response) => {
  const contact = await prisma.contact.findFirst({ where: { id: String(req.params['id']), userId: req.apiUser!.userId } });
  if (!contact) { res.status(404).json({ error: 'Contact not found' }); return; }
  sendVcf(res, contact.displayName, [contact]);
});
