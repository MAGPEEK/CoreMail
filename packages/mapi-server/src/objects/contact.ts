/**
 * 10.16.0: contacts as IPM.Contact messages of the Contacts folder (MS-OXOCNTC; property IDs from
 * MS-OXPROPS). The vCard is the source of every property: objects/contact-view.ts maps it to
 * the fixed MAPI slots; this module encodes those slots as properties and back.
 *
 *  - E-mail 1–3 (2.2.1.2): PidLidEmailNEmailAddress with address type SMTP, the original
 *    display name (the SMTP address) and a one-off original entry ID;
 *    PidLidAddressBookProviderEmailList / …ArrayType list the addresses set.
 *  - Dates (2.2.1.5): PidTagBirthday at 11:59 UTC and PidLidBirthdayLocal at 0:00 of the date
 *    (likewise the anniversary); a date without a year has no MAPI form and is not served. A
 *    date the client writes is read as the nearest calendar day (either property).
 *  - File as (2.2.1.1.11/12): PidLidFileUnder; PidLidFileUnderId 0xFFFFFFFF (a user-provided
 *    string) only for an explicit one, otherwise left to the client.
 *  - Notes = PidTagBody (an RTF-only body is read as text, appointment-write.ts bodyOf);
 *    categories = PidNameKeywords; children = PidTagChildrensNames.
 * A save writes only the fields whose properties the client changed against what it was
 * served (patched into the stored vCard, never rebuilt): anything the slots did not show stays.
 */
import { makeId, messageEntryId, folderEntryId, objectKey } from '../ids.js';
import { changeKey, changeNumberId, downloadPcl, sourceKey } from '../ics/keys.js';
import { lookupProperty, stringProp, type PropertyBag } from '../props/bag.js';
import { MessageFlag, ObjectType, PropType, Tag, tag } from '../props/tags.js';
import type { NamedPropertyMap } from '../props/named.js';
import type { PropValue } from '../props/values.js';
import { guid, Named as AppointmentNamed, namedTag, type NamedDef } from './appointment.js';
import { bodyOf } from './appointment-write.js';
import { oneOffEntryId } from './props.js';
import {
  ADDRESS_PARTS, ADDRESS_SLOTS, EMPTY_ITEM, VIEW_FIELDS, buildContact, contactItemOf, contactVcard, contactView,
  type ContactItem, type ContactView,
} from './contact-view.js';
import { sameContactCard } from '@coremail/storage/contact-card';
import type { LogonState } from './state.js';
import type { ContactRecord } from '../store/types.js';

const T = PropType;
const PSETID_ADDRESS = guid('00062004-0000-0000-C000-000000000046');
const A = (lid: number, type: number = T.String): NamedDef => [PSETID_ADDRESS, lid, type];

/** The named properties of contacts (PSETID_Address LIDs, MS-OXPROPS). */
export const ContactNamed = {
  FileUnder: A(0x8005), FileUnderId: A(0x8006, T.Integer32),
  HomeAddress: A(0x801a), WorkAddress: A(0x801b), OtherAddress: A(0x801c),
  AddressBookProviderEmailList: A(0x8028, T.MultipleInteger32), AddressBookProviderArrayType: A(0x8029, T.Integer32),
  YomiFirstName: A(0x802c), YomiLastName: A(0x802d), YomiCompanyName: A(0x802e),
  WorkAddressStreet: A(0x8045), WorkAddressCity: A(0x8046), WorkAddressState: A(0x8047),
  WorkAddressPostalCode: A(0x8048), WorkAddressCountry: A(0x8049), WorkAddressPostOfficeBox: A(0x804a),
  InstantMessagingAddress: A(0x8062),
  Email1DisplayName: A(0x8080), Email1AddressType: A(0x8082), Email1EmailAddress: A(0x8083),
  Email1OriginalDisplayName: A(0x8084), Email1OriginalEntryId: A(0x8085, T.Binary),
  Email2DisplayName: A(0x8090), Email2AddressType: A(0x8092), Email2EmailAddress: A(0x8093),
  Email2OriginalDisplayName: A(0x8094), Email2OriginalEntryId: A(0x8095, T.Binary),
  Email3DisplayName: A(0x80a0), Email3AddressType: A(0x80a2), Email3EmailAddress: A(0x80a3),
  Email3OriginalDisplayName: A(0x80a4), Email3OriginalEntryId: A(0x80a5, T.Binary),
  BirthdayLocal: A(0x80de, T.Time), WeddingAnniversaryLocal: A(0x80df, T.Time),
  Keywords: AppointmentNamed.Keywords,
} as const satisfies Record<string, NamedDef>;

const S = (id: number): number => tag(id, T.String);
/** The tagged contact properties (MS-OXPROPS). */
export const ContactTag = {
  Account: S(0x3a00), Generation: S(0x3a05), GivenName: S(0x3a06), GovernmentIdNumber: S(0x3a07),
  BusinessTelephoneNumber: S(0x3a08), HomeTelephoneNumber: S(0x3a09), Surname: S(0x3a11), CompanyName: S(0x3a16),
  Title: S(0x3a17), DepartmentName: S(0x3a18), OfficeLocation: S(0x3a19), Business2TelephoneNumber: S(0x3a1b),
  MobileTelephoneNumber: S(0x3a1c), RadioTelephoneNumber: S(0x3a1d), CarTelephoneNumber: S(0x3a1e),
  OtherTelephoneNumber: S(0x3a1f), PagerTelephoneNumber: S(0x3a21), BusinessFaxNumber: S(0x3a24), HomeFaxNumber: S(0x3a25),
  AssistantTelephoneNumber: S(0x3a2e), Home2TelephoneNumber: S(0x3a2f), Assistant: S(0x3a30),
  WeddingAnniversary: tag(0x3a41, T.Time), Birthday: tag(0x3a42, T.Time), MiddleName: S(0x3a44), DisplayNamePrefix: S(0x3a45),
  SpouseName: S(0x3a48), CustomerId: S(0x3a4a), ManagerName: S(0x3a4e), Nickname: S(0x3a4f), BusinessHomePage: S(0x3a51),
  CompanyMainTelephoneNumber: S(0x3a57), ChildrensNames: tag(0x3a58, T.MultipleString),
  HomeAddressCity: S(0x3a59), HomeAddressCountry: S(0x3a5a), HomeAddressPostalCode: S(0x3a5b),
  HomeAddressStateOrProvince: S(0x3a5c), HomeAddressStreet: S(0x3a5d), HomeAddressPostOfficeBox: S(0x3a5e),
  OtherAddressCity: S(0x3a5f), OtherAddressCountry: S(0x3a60), OtherAddressPostalCode: S(0x3a61),
  OtherAddressStateOrProvince: S(0x3a62), OtherAddressStreet: S(0x3a63), OtherAddressPostOfficeBox: S(0x3a64),
} as const;

const N = ContactNamed;
const P = ContactTag;
type Where = number | NamedDef;

/** View field → its property (e-mail addresses, dates, notes and lists have their own rules). */
const FIELD_PROPS: Readonly<Record<string, Where>> = {
  DisplayName: Tag.DisplayName, FileAs: N.FileUnder,
  GivenName: P.GivenName, MiddleName: P.MiddleName, Surname: P.Surname, DisplayNamePrefix: P.DisplayNamePrefix, Generation: P.Generation,
  Nickname: P.Nickname, CompanyName: P.CompanyName, DepartmentName: P.DepartmentName, Title: P.Title,
  OfficeLocation: P.OfficeLocation, YomiFirstName: N.YomiFirstName, YomiLastName: N.YomiLastName, YomiCompanyName: N.YomiCompanyName,
  CustomerId: P.CustomerId, GovernmentIdNumber: P.GovernmentIdNumber, Account: P.Account,
  SpouseName: P.SpouseName, Assistant: P.Assistant, ManagerName: P.ManagerName,
  BusinessPhone: P.BusinessTelephoneNumber, Business2Phone: P.Business2TelephoneNumber, HomePhone: P.HomeTelephoneNumber,
  Home2Phone: P.Home2TelephoneNumber, MobilePhone: P.MobileTelephoneNumber, PagerPhone: P.PagerTelephoneNumber,
  BusinessFax: P.BusinessFaxNumber, HomeFax: P.HomeFaxNumber, CompanyMainPhone: P.CompanyMainTelephoneNumber,
  CarPhone: P.CarTelephoneNumber, RadioPhone: P.RadioTelephoneNumber, AssistantPhone: P.AssistantTelephoneNumber,
  OtherPhone: P.OtherTelephoneNumber, WebPage: P.BusinessHomePage, ImAddress: N.InstantMessagingAddress,
  WorkAddressStreet: N.WorkAddressStreet, WorkAddressCity: N.WorkAddressCity, WorkAddressState: N.WorkAddressState,
  WorkAddressPostalCode: N.WorkAddressPostalCode, WorkAddressCountry: N.WorkAddressCountry, WorkAddressPostOfficeBox: N.WorkAddressPostOfficeBox,
  HomeAddressStreet: P.HomeAddressStreet, HomeAddressCity: P.HomeAddressCity, HomeAddressState: P.HomeAddressStateOrProvince,
  HomeAddressPostalCode: P.HomeAddressPostalCode, HomeAddressCountry: P.HomeAddressCountry, HomeAddressPostOfficeBox: P.HomeAddressPostOfficeBox,
  OtherAddressStreet: P.OtherAddressStreet, OtherAddressCity: P.OtherAddressCity, OtherAddressState: P.OtherAddressStateOrProvince,
  OtherAddressPostalCode: P.OtherAddressPostalCode, OtherAddressCountry: P.OtherAddressCountry, OtherAddressPostOfficeBox: P.OtherAddressPostOfficeBox,
};

const EMAILS = [
  { field: 'Email1', bit: 0x01, index: 0, address: N.Email1EmailAddress, type: N.Email1AddressType, name: N.Email1DisplayName, original: N.Email1OriginalDisplayName, entryId: N.Email1OriginalEntryId },
  { field: 'Email2', bit: 0x02, index: 1, address: N.Email2EmailAddress, type: N.Email2AddressType, name: N.Email2DisplayName, original: N.Email2OriginalDisplayName, entryId: N.Email2OriginalEntryId },
  { field: 'Email3', bit: 0x04, index: 2, address: N.Email3EmailAddress, type: N.Email3AddressType, name: N.Email3DisplayName, original: N.Email3OriginalDisplayName, entryId: N.Email3OriginalEntryId },
] as const;

const COMPOSITE_ADDRESS = { Work: N.WorkAddress, Home: N.HomeAddress, Other: N.OtherAddress } as const;

export const CONTACT_CLASS = 'IPM.Contact';
/** PidLidFileUnderId: PidLidFileUnder is a user-provided string (MS-OXOCNTC 2.2.1.1.12). */
const FILE_UNDER_USER = 0xffffffff;
const NATIVE_BODY_PLAIN = 1;
const HALF_DAY_MS = 12 * 3600_000;
// shortcut: UTC−11/−12 and UTC+14 midnights fall on the wrong side of 10:30 UTC; use the user's time zone if that matters.
const LOCAL_MIDNIGHT_SHIFT_MS = 13.5 * 3600_000;

/** Registers every contact property name (a client may resolve them without creating). */
export function registerContactNames(named: NamedPropertyMap): void {
  for (const d of Object.values(ContactNamed)) namedTag(named, d);
}

function tagOf(logon: LogonState, w: Where): number | null {
  return typeof w === 'number' ? w : namedTag(logon.named, w);
}

/** A full date ("YYYY-MM-DD") at `hour`:`minute` UTC; null for none or a date without a year. */
function dateAt(date: string, hour: number, minute: number): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour, minute)) : null;
}

/** The calendar day a PidLid…Local date names (0:00 of the date, no zone): the nearest day. */
const dayOf = (d: Date | undefined): string => (d ? new Date(d.getTime() + HALF_DAY_MS).toISOString().slice(0, 10) : '');

/**
 * The calendar day a PidTagBirthday / PidTagWeddingAnniversary names: 11:59 UTC of the date as
 * served, or the client's local midnight as UTC (UTC−10 … UTC+13, Hawaii … New Zealand summer): a time
 * from 10:30 UTC of the day before to 10:30 UTC of the date names the date.
 */
const utcDayOf = (d: Date | undefined): string => {
  if (!d) return '';
  const asServed = d.getUTCHours() === 11 && d.getUTCMinutes() === 59;
  return new Date(d.getTime() + (asServed ? 0 : LOCAL_MIDNIGHT_SHIFT_MS)).toISOString().slice(0, 10);
};

/** Lines of a postal address as the composite PidLid…Address shows them. */
function addressText(view: ContactView, prefix: string): string {
  const v = (part: string): string => view[`${prefix}Address${part}`] ?? '';
  const town = [v('PostalCode'), v('City')].filter(Boolean).join(' ');
  return [v('Street'), v('PostOfficeBox'), town, v('State'), v('Country')].filter(Boolean).join('\r\n');
}

/** The contact's own properties (no identity), computed from the stored vCard. */
function contentOf(logon: LogonState, item: ContactItem): PropertyBag {
  const bag: PropertyBag = new Map();
  const set = (w: Where, value: PropValue): void => {
    const t = tagOf(logon, w);
    if (t !== null) bag.set(t, value);
  };
  const view = contactView(item);
  for (const [field, w] of Object.entries(FIELD_PROPS)) if (view[field]) set(w, view[field]!);
  bag.set(Tag.Subject, view['DisplayName'] ?? '');
  bag.set(Tag.NormalizedSubject, view['DisplayName'] ?? '');
  if (item.card.fileAs.trim()) set(N.FileUnderId, FILE_UNDER_USER);
  const listed: number[] = [];
  let bits = 0;
  for (const e of EMAILS) {
    const address = view[e.field];
    if (!address) continue;
    const name = item.card.displayName.trim();
    set(e.address, address);
    set(e.type, 'SMTP');
    set(e.name, name ? `${name} (${address})` : address);
    set(e.original, address);
    set(e.entryId, oneOffEntryId(name || address, address));
    listed.push(e.index);
    bits |= e.bit;
  }
  if (listed.length > 0) {
    set(N.AddressBookProviderEmailList, listed);
    set(N.AddressBookProviderArrayType, bits);
  }
  for (const a of ADDRESS_SLOTS) {
    const text = addressText(view, a.prefix);
    if (text) set(COMPOSITE_ADDRESS[a.prefix], text);
  }
  const birthday = view['Birthday'] ?? '';
  const anniversary = view['Anniversary'] ?? '';
  const dates: Array<[Date | null, Where]> = [
    [dateAt(birthday, 11, 59), P.Birthday], [dateAt(birthday, 0, 0), N.BirthdayLocal],
    [dateAt(anniversary, 11, 59), P.WeddingAnniversary], [dateAt(anniversary, 0, 0), N.WeddingAnniversaryLocal],
  ];
  for (const [d, w] of dates) if (d) set(w, d);
  if (item.card.categories.length > 0) set(N.Keywords, item.card.categories);
  if (item.children.length > 0) set(P.ChildrensNames, item.children);
  bag.set(Tag.Body, item.card.notes);
  bag.set(Tag.NativeBody, NATIVE_BODY_PLAIN);
  return bag;
}

/** A contact of the Contacts folder (`counter` = its message counter): identity as a stored message, content from the vCard. */
export function contactOf(logon: LogonState, folderCounter: bigint, counter: bigint, record: ContactRecord): PropertyBag {
  const { guids } = logon;
  const bag: PropertyBag = new Map();
  bag.set(Tag.Mid, makeId(counter));
  bag.set(Tag.InstID, makeId(counter));
  bag.set(Tag.InstanceNum, 0);
  bag.set(Tag.RowType, 1);
  bag.set(Tag.FolderId, makeId(folderCounter));
  bag.set(Tag.ParentFolderId, makeId(folderCounter));
  bag.set(Tag.EntryId, messageEntryId(guids, folderCounter, counter));
  bag.set(Tag.ParentEntryId, folderEntryId(guids, folderCounter));
  bag.set(Tag.RecordKey, messageEntryId(guids, folderCounter, counter));
  bag.set(Tag.InstanceKey, objectKey('contact-instance', record.id));
  bag.set(Tag.SearchKey, objectKey('contact-search', record.id));
  bag.set(Tag.SourceKey, sourceKey(guids, counter));
  bag.set(Tag.ParentSourceKey, sourceKey(guids, folderCounter));
  bag.set(Tag.ChangeKey, changeKey(guids, record.changeNumber));
  bag.set(Tag.PredecessorChangeList, downloadPcl(guids, { modSeq: record.changeNumber, pcl: record.pcl }));
  bag.set(Tag.ChangeNumber, changeNumberId(record.changeNumber));
  bag.set(Tag.ObjectType, ObjectType.Message);
  bag.set(Tag.MessageClass, CONTACT_CLASS);
  bag.set(Tag.MessageFlags, MessageFlag.Read);
  bag.set(Tag.Read, true);
  bag.set(Tag.MessageSize, Buffer.byteLength(record.vcardData));
  bag.set(Tag.CreationTime, record.createdAt);
  bag.set(Tag.LastModificationTime, record.updatedAt);
  bag.set(Tag.Importance, 1);
  for (const [t, v] of contentOf(logon, contactItemOf(record.vcardData))) bag.set(t, v);
  return bag;
}

// ── Write side ───────────────────────────────────────────────────────────────

/** What a property bag says about the contact (absent = empty). */
interface ContactFields {
  view: ContactView;
  /** Birthday / anniversary as PidTag… and as PidLid…Local say them ("YYYY-MM-DD" or ""). */
  dates: Record<'Birthday' | 'BirthdayLocal' | 'Anniversary' | 'AnniversaryLocal', string>;
  /** undefined: the save leaves the notes as they are (appointment-write.ts bodyOf). */
  notes: string | undefined;
  categories: string[];
  children: string[];
}

type BodyMode = 'served' | 'online' | 'upload';

function fieldsOf(logon: LogonState, bag: PropertyBag, mode: BodyMode, served?: PropertyBag): ContactFields {
  const value = (w: Where): unknown => {
    const t = tagOf(logon, w);
    const r = t === null ? null : lookupProperty(bag, t);
    return r?.found && 'value' in r ? r.value : undefined;
  };
  const str = (w: Where): string => {
    const t = tagOf(logon, w);
    return (t === null ? undefined : stringProp(bag, t)) ?? '';
  };
  const time = (w: Where): Date | undefined => { const v = value(w); return v instanceof Date && !Number.isNaN(v.getTime()) ? v : undefined; };
  const list = (w: Where): string[] => { const v = value(w); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; };
  const view: ContactView = {};
  for (const [field, w] of Object.entries(FIELD_PROPS)) view[field] = str(w);
  for (const e of EMAILS) {
    // an address book address (not SMTP) is named by its original display name, the SMTP address (2.2.1.2.4)
    const type = str(e.type);
    view[e.field] = type && type.toUpperCase() !== 'SMTP' ? str(e.original) || str(e.address) : str(e.address);
  }
  return {
    view,
    dates: {
      Birthday: utcDayOf(time(P.Birthday)), BirthdayLocal: dayOf(time(N.BirthdayLocal)),
      Anniversary: utcDayOf(time(P.WeddingAnniversary)), AnniversaryLocal: dayOf(time(N.WeddingAnniversaryLocal)),
    },
    notes: bodyOf(bag, mode, served),
    categories: list(N.Keywords),
    children: list(P.ChildrensNames),
  };
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The date a save gives: the property the client changed (the local one first), else the stored date. */
function changedDate(f: ContactFields, b: ContactFields, which: 'Birthday' | 'Anniversary', stored: string): string {
  const local = `${which}Local` as const;
  if (f.dates[local] !== b.dates[local]) return f.dates[local];
  return f.dates[which] !== b.dates[which] ? f.dates[which] : stored;
}

const sameItem = (a: ContactItem, b: ContactItem): boolean =>
  sameContactCard(a.card, b.card) && sameList(a.children, b.children)
  && sameList(a.card.phones.map((_, i) => a.phoneKinds[i] ?? ''), b.card.phones.map((_, i) => b.phoneKinds[i] ?? ''))
  && Object.keys(a.extras).every((k) => a.extras[k as keyof ContactItem['extras']] === b.extras[k as keyof ContactItem['extras']]);

/**
 * The vCard a save writes, or null when nothing changed. `served` = the properties the client got
 * (null: a new contact), `final` = the message as it saves it, `stored` = the contact's current
 * vCard (null: new); `upload`: `final` is a cached-mode upload (the whole message).
 */
export function contactVcardOf(
  logon: LogonState, served: PropertyBag | null, final: PropertyBag, stored: string | null, upload: boolean,
): string | null {
  const item = stored === null ? EMPTY_ITEM : contactItemOf(stored);
  const current = contactView(item);
  const b = fieldsOf(logon, served ?? new Map(), 'served');
  const f = fieldsOf(logon, final, upload ? 'upload' : 'online', served ?? undefined);
  const view: ContactView = { ...current };
  for (const k of VIEW_FIELDS) if (k in f.view && f.view[k] !== b.view[k]) view[k] = f.view[k]!;
  view['Birthday'] = changedDate(f, b, 'Birthday', current['Birthday'] ?? '');
  view['Anniversary'] = changedDate(f, b, 'Anniversary', current['Anniversary'] ?? '');
  if (f.notes !== undefined && f.notes !== b.notes) view['Notes'] = f.notes;
  const next = buildContact(item, {
    view,
    categories: sameList(f.categories, b.categories) ? item.card.categories : f.categories,
    children: sameList(f.children, b.children) ? [...item.children] : f.children,
  });
  if (stored !== null && sameItem(next, item)) return null;
  return contactVcard(stored ?? '', item, next);
}

/** Is a message of this class kept as a contact (MS-OXOCNTC 2.2.1.11.2)? Contact groups (IPM.DistList) are not. */
export function isContactClass(cls: string | undefined): boolean {
  return cls === undefined || /^ipm\.contact(\.|$)/i.test(cls);
}
