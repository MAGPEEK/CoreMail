/**
 * .vcf export of contacts ("Als vCard speichern" / "Als vCard freigeben"): a fresh vCard 3.0
 * from the fields a contact shows. The stored vCard is not sent on: it may hold private notes,
 * categories and properties of other clients (customer or government id, account name).
 */
import {
  applyContactCard, contactCardFromRow, emptyContactCard, setVcardPhoto, setVcardText, vcardPhoneKinds, vcardPhoto, vcardUidKey,
  type ContactRowFlat,
} from '@coremail/storage';

/** A larger photo is left out: many mail systems refuse or cut such a card. */
const MAX_PHOTO_BYTES = 100 * 1024;
/** Photos of one file together (a contact list). */
const MAX_FILE_PHOTO_BYTES = 1024 * 1024;

/** One file with a card per contact. */
export function exportContacts(rows: readonly ContactRowFlat[]): string {
  let photoBytes = 0;
  return rows.map((row) => {
    const card = { ...contactCardFromRow(row), notes: '', categories: [], fileAs: '' };
    let vcard = applyContactCard('', card, { phoneKinds: vcardPhoneKinds(row.vcardData) });
    const uid = vcardUidKey(row.vcardData);
    if (uid) vcard = setVcardText(vcard, 'UID', uid);
    const photo = vcardPhoto(row.vcardData);
    if (photo && photo.data.length <= MAX_PHOTO_BYTES && photoBytes + photo.data.length <= MAX_FILE_PHOTO_BYTES) {
      photoBytes += photo.data.length;
      vcard = setVcardPhoto(vcard, photo);
    }
    return vcard;
  }).join('');
}

/** A contact row for someone known by name and address only (directory entry, plain list member). */
export function addressRow(name: string, email: string): ContactRowFlat {
  return { vcardData: applyContactCard('', { ...emptyContactCard(), displayName: name.trim() || email, emails: [{ type: 'other', value: email }] }) };
}

/** File name of the export, safe on every system. */
export function vcardFileName(name: string): string {
  const clean = [...name.replace(/[\p{C}<>:"/\\|?*]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('').replace(/^[. ]+|[. ]+$/g, '');
  return `${clean || 'Kontakt'}.vcf`;
}
