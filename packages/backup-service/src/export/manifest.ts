/**
 * Manifest of a CoreMail ZIP mailbox backup (9.3): `coremail-manifest.json`
 * at the archive root. It carries what the .eml / .vcf files cannot — the exact
 * folder name (the path segment is sanitized for file systems), the IMAP
 * flags and (9.5) the internal (received) date of every message, and (9.5) the
 * display names of the plain-address members of every contact group (a vCard
 * MEMBER carries no name) — so a restore puts everything back as it was.
 * Archives without a manifest (before 9.3) restore from the paths
 * `mail/<folder>/<uid>.eml` with the flag \Seen. Additions stay optional, so
 * the format version stays 1. Pure.
 */
import { createHash } from 'node:crypto';
import type { ContactGroupMember } from '@coremail/storage';

export const MANIFEST_NAME = 'coremail-manifest.json';
/**
 * 10.13: SHA-256 of the manifest in `sha256sum` format next to it, so the
 * manifest (and through its per-file hashes every entry) can be verified with
 * standard tools: `sha256sum -c coremail-manifest.sha256`.
 */
export const MANIFEST_HASH_NAME = 'coremail-manifest.sha256';

/** Max. length of an export's case reference. */
export const CASE_REFERENCE_MAX = 100;

export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** Content of MANIFEST_HASH_NAME for a manifest JSON. */
export function manifestHashLine(manifestJson: string): string {
  return `${sha256Hex(manifestJson)}  ${MANIFEST_NAME}\n`;
}

/**
 * Validates an optional case reference (export evidence): absent / empty → null,
 * otherwise trimmed, at most CASE_REFERENCE_MAX characters, no control characters.
 */
export function parseCaseReference(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== 'string') return { ok: false, error: 'caseReference must be a string' };
  const s = v.trim();
  if (!s) return { ok: true, value: null };
  if (s.length > CASE_REFERENCE_MAX) return { ok: false, error: `caseReference: at most ${CASE_REFERENCE_MAX} characters` };
  if (/[\u0000-\u001f\u007f]/.test(s)) return { ok: false, error: 'caseReference: control characters are not allowed' };
  return { ok: true, value: s };
}

/** 9.3 review: the manifest is read (and JSON-parsed) only up to a limit — at least 16 MiB. */
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/**
 * 10.10.6: the manifest grows with the archive (about 150 bytes per message), so a
 * fixed 16 MiB dropped the folders and flags of every mailbox above ~100k messages.
 * 1 KiB per archive entry, at least 16 MiB, at most 128 MiB (~850k messages; the
 * service shares a 2 GiB container, and buffer + string + parsed objects are several times that).
 */
export function maxManifestBytes(entries: number): number {
  return Math.min(128 * 1024 * 1024, Math.max(MAX_MANIFEST_BYTES, entries * 1024));
}
export const MANIFEST_FORMAT = 'coremail-mailbox-backup';

export interface ManifestMessage {
  /** Entry name in the archive, e.g. `mail/INBOX/12.eml`. */
  path: string;
  /** Exact folder name (index into `folders`). */
  folder: number;
  flags: string[];
  /** Date header of the message (ISO). */
  date: string;
  /** 9.5: internal date (when the message arrived in the mailbox, ISO); absent before 9.5. */
  internalDate?: string;
  size: number;
  /** 10.13: SHA-256 (hex) of the entry's bytes; absent before 10.13. */
  sha256?: string;
}

/** 10.13: a non-mail entry of the archive (contacts, calendars) with its hash. */
export interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
}

/** 9.5: one contact group of the archive (`contacts/<id>.vcf`). */
export interface ManifestContactGroup {
  path: string;
  /** Plain-address members with their display name. */
  memberNames: Array<{ address: string; name: string }>;
}

export interface BackupManifest {
  format: typeof MANIFEST_FORMAT;
  version: 1;
  createdAt: string;
  userId: string;
  folders: string[];
  messages: ManifestMessage[];
  contactGroups?: ManifestContactGroup[];
  /** 10.13: every other entry with its hash (contacts, contact groups, calendars). */
  files?: ManifestFile[];
  /** 10.13: case reference of an admin export. */
  caseReference?: string;
}

const iso = (d: Date): string => (Number.isNaN(d.getTime()) ? new Date(0) : d).toISOString();

/** Collects folder names, message rows and contact groups while the archive is written. */
export class ManifestBuilder {
  private readonly folders: string[] = [];
  private readonly folderIndex = new Map<string, number>();
  private readonly messages: ManifestMessage[] = [];
  private readonly contactGroups: ManifestContactGroup[] = [];
  private readonly files: ManifestFile[] = [];

  constructor(
    private readonly userId: string,
    private readonly createdAt: Date = new Date(),
    private readonly caseReference: string | null = null,
  ) {}

  /** 10.13: records a non-mail entry with its hash. */
  addFile(path: string, content: Buffer | string): void {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    this.files.push({ path, size: buf.length, sha256: sha256Hex(buf) });
  }

  add(path: string, folder: string, flags: string[], date: Date, size: number, internalDate?: Date, sha256?: string): void {
    let idx = this.folderIndex.get(folder);
    if (idx === undefined) {
      idx = this.folders.length;
      this.folders.push(folder);
      this.folderIndex.set(folder, idx);
    }
    this.messages.push({
      path, folder: idx, flags: [...flags], date: iso(date),
      ...(internalDate && !Number.isNaN(internalDate.getTime()) ? { internalDate: internalDate.toISOString() } : {}),
      size,
      ...(sha256 ? { sha256 } : {}),
    });
  }

  /** Records a contact group entry; only named address members need to be kept. */
  addContactGroup(path: string, members: readonly ContactGroupMember[]): void {
    const memberNames = members.flatMap((m) => (m.kind === 'address' && m.name ? [{ address: m.address, name: m.name }] : []));
    if (memberNames.length) this.contactGroups.push({ path, memberNames });
  }

  build(): BackupManifest {
    return {
      format: MANIFEST_FORMAT,
      version: 1,
      createdAt: this.createdAt.toISOString(),
      userId: this.userId,
      folders: [...this.folders],
      messages: this.messages,
      ...(this.contactGroups.length ? { contactGroups: this.contactGroups } : {}),
      ...(this.files.length ? { files: this.files } : {}),
      ...(this.caseReference ? { caseReference: this.caseReference } : {}),
    };
  }
}

export interface ManifestLookup {
  folder: string;
  flags: string[];
  /** 9.5: internal date from the archive; null when the manifest has none (or it is invalid). */
  internalDate: Date | null;
  /** SHA-256 of the entry, when the manifest has one. */
  sha256?: string;
}

/** The manifest object, or null when the JSON is not a CoreMail manifest. */
function manifestObject(json: string): (Partial<BackupManifest> & Pick<BackupManifest, 'folders' | 'messages'>) | null {
  let m: unknown;
  try { m = JSON.parse(json); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  const o = m as Partial<BackupManifest>;
  if (o.format !== MANIFEST_FORMAT || !Array.isArray(o.folders) || !Array.isArray(o.messages)) return null;
  return o as Partial<BackupManifest> & Pick<BackupManifest, 'folders' | 'messages'>;
}

function validDate(v: unknown): Date | null {
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Parses a manifest (tolerant: unknown/invalid rows are ignored) into a map
 * entry path → folder + flags + internal date. Null when the JSON is not a CoreMail manifest.
 */
export function parseManifest(json: string): Map<string, ManifestLookup> | null {
  const o = manifestObject(json);
  if (!o) return null;
  const folders = o.folders.map((f) => (typeof f === 'string' ? f : null));
  const out = new Map<string, ManifestLookup>();
  for (const row of o.messages) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Partial<ManifestMessage>;
    const folder = typeof r.folder === 'number' ? folders[r.folder] : null;
    if (typeof r.path !== 'string' || !folder) continue;
    const flags = Array.isArray(r.flags) ? r.flags.filter((f): f is string => typeof f === 'string') : [];
    out.set(r.path, { folder, flags, internalDate: validDate(r.internalDate), ...(typeof r.sha256 === 'string' ? { sha256: r.sha256 } : {}) });
  }
  return out;
}

/** Max. length of a member display name taken from an archive. */
const MAX_MEMBER_NAME = 200;

/** A member name from an archive: no control characters, length-capped. */
function cleanMemberName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_MEMBER_NAME);
}

/** 9.5: entry path → named address members of each contact group (empty map for older manifests). */
export function parseManifestContactGroups(json: string): Map<string, ContactGroupMember[]> {
  const out = new Map<string, ContactGroupMember[]>();
  const groups: unknown = manifestObject(json)?.contactGroups;
  if (!Array.isArray(groups)) return out;
  for (const g of groups as Array<Partial<ManifestContactGroup> | null>) {
    if (!g || typeof g !== 'object' || typeof g.path !== 'string' || !Array.isArray(g.memberNames)) continue;
    out.set(g.path, g.memberNames.flatMap((m): ContactGroupMember[] => (
      m && typeof m.address === 'string' && typeof m.name === 'string'
        ? [{ kind: 'address', address: m.address, name: cleanMemberName(m.name) }]
        : []
    )));
  }
  return out;
}
