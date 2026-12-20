/**
 * Notes class module ([MS-ASNOTE], EAS 14.0+): the user's notes as one folder (FolderSync
 * type 10). 10.20: writes go through storage note-store.ts (the single writer); notes in
 * the trash are not listed (a webmail delete reaches the device as a Delete at once) and a
 * device Delete moves the note to the trash. Writes are announced like the REST routes
 * (realtime `notes`).
 */
import { prisma } from '@coremail/storage/prisma';
import { announceUserEvent, createNote, deleteNote, updateNote, NoteRuleError } from '@coremail/storage';
import type { UserEventAction } from '@coremail/core';
import { noteChange, renderNote, type NoteRow } from './notes-codec.js';
import { PIM_STATUS, versionOf, type PimClassModule, type PimCollection } from './types.js';

export const NOTES_COLLECTION_ID = 'notes:default';
const FOLDER_NAME = 'Notizen';
const NOTE_SELECT = { id: true, subject: true, body: true, categories: true, updatedAt: true } as const;

function announce(userId: string, action: UserEventAction, ids: string[]): void {
  announceUserEvent(userId, { type: 'notes', action, ids });
}

/** A note of the collection outside the trash, or null. */
async function findNote(col: PimCollection, id: string): Promise<NoteRow | null> {
  return prisma.note.findFirst({ where: { id, userId: col.key, deletedAt: null }, select: NOTE_SELECT });
}

export const notesModule: PimClassModule<NoteRow> = {
  className: 'Notes',
  idPrefix: 'notes:',
  feature: 'notes',
  protocolFeature: 'notesClass',

  async folders() {
    return [{ serverId: NOTES_COLLECTION_ID, displayName: FOLDER_NAME, type: '10' }];
  },

  async collection(userId, collectionId) {
    return collectionId === NOTES_COLLECTION_ID ? { id: collectionId, userId, key: userId } : null;
  },

  async states(col) {
    const rows = await prisma.note.findMany({ where: { userId: col.key, deletedAt: null }, select: { id: true, updatedAt: true } });
    return rows.map((r) => ({ serverId: r.id, version: versionOf(r.updatedAt), inFilter: true }));
  },

  async load(col, ids) {
    if (ids.length === 0) return [];
    return prisma.note.findMany({ where: { userId: col.key, id: { in: ids }, deletedAt: null }, select: NOTE_SELECT });
  },

  rowId: (row) => row.id,
  rowVersion: (row) => versionOf(row.updatedAt),
  render: (row, ctx) => renderNote(row, ctx),

  async create(col, data, ctx) {
    try {
      const note = await createNote(col.key, noteChange(data, null, ctx));
      announce(col.key, 'create', [note.id]);
      return { ok: true, serverId: note.id, version: versionOf(note.updatedAt) };
    } catch (err) {
      if (err instanceof NoteRuleError) return { ok: false, status: PIM_STATUS.CONVERSION_ERROR }; // note limit
      throw err;
    }
  },

  async update(col, serverId, data, ctx) {
    const note = await findNote(col, serverId);
    if (!note) return { ok: false, status: PIM_STATUS.OBJECT_NOT_FOUND };
    const saved = await updateNote(col.key, note.id, noteChange(data, note, ctx));
    if (!saved) return { ok: false, status: PIM_STATUS.OBJECT_NOT_FOUND };
    announce(col.key, 'update', [saved.id]);
    return { ok: true, serverId: saved.id, version: versionOf(saved.updatedAt) };
  },

  async remove(col, serverId) {
    const note = await findNote(col, serverId);
    if (!note) return false;
    await deleteNote(col.key, note.id);
    announce(col.key, 'delete', [note.id]);
    return true;
  },

  async fingerprint(col) {
    const where = { userId: col.key, deletedAt: null };
    const [count, newest] = await Promise.all([
      prisma.note.count({ where }),
      prisma.note.aggregate({ where, _max: { updatedAt: true } }),
    ]);
    return `${count}:${newest._max.updatedAt?.getTime() ?? 0}`;
  },
};
