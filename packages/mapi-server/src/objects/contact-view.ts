/**
 * 10.16.0: a contact as the Contacts folder shows it (MS-OXOCNTC) — pure, no MAPI encoding.
 *
 * MAPI has fixed slots (Email1–3, one property per phone kind, three postal addresses, one web
 * page, one IM address); a CoreMail contact has typed lists of any length in its vCard (the
 * source of truth, storage contacts/). Same model as the ActiveSync class (activesync
 * pim/contacts-view.ts): every slot shows one list entry; a client change is applied slot by slot
 * to the entry the slot showed (its type, kind, group and vCard parameters stay), an emptied slot
 * removes its entry, a value in a slot that showed nothing appends an entry of the slot's type.
 * Entries no slot showed (a fourth e-mail address, a third work phone, an MMS number) are never
 * touched — the client could not see them, so it cannot have meant to change them.
 *
 * Slot assignment (the first unassigned entry the slot accepts, in this order):
 *   Email1–3            the first three e-mail addresses (any type)
 *   Business(2)Phone    the first two `work` phones      Home(2)Phone   the first two `home` phones
 *   MobilePhone         the first `mobile` phone         PagerPhone     the first `pager` phone
 *   BusinessFax/HomeFax `fax` phones of kind work-fax / home-fax first, then any `fax` phone
 *   CompanyMain/Car/Radio/AssistantPhone  `other` phones of that kind (storage ContactPhoneKind)
 *   OtherPhone          the first `other` phone without a kind
 *   Work/Home/OtherAddress  the first `work` / `home` / `other` address
 *   WebPage             the first web page               ImAddress      the first chat address
 */
import {
  ADDRESS_FIELDS, applyContactPatch, displayNameFromParts, emptyAddress, emptyContactCard, fileAsOf,
  type ContactAddress, type ContactAddressType, type ContactCard, type ContactName,
} from '@coremail/storage/contact-card';
import {
  applyContactCard, contactCardFromVcard, setVcardRelated, setVcardText, vcardPhoneKinds, vcardRelated, vcardText,
  CONTACT_RELATED_TYPES, CONTACT_TEXT_PROPERTIES, type ContactPhoneKind,
} from '@coremail/storage';

/** Single values outside the card: their own vCard property or the first related person of a type. */
const EXTRA_STORE = {
  OfficeLocation: { property: CONTACT_TEXT_PROPERTIES.officeLocation },
  YomiFirstName: { property: CONTACT_TEXT_PROPERTIES.phoneticGiven },
  YomiLastName: { property: CONTACT_TEXT_PROPERTIES.phoneticFamily },
  YomiCompanyName: { property: CONTACT_TEXT_PROPERTIES.phoneticCompany },
  CustomerId: { property: CONTACT_TEXT_PROPERTIES.customerId },
  GovernmentIdNumber: { property: CONTACT_TEXT_PROPERTIES.governmentId },
  Account: { property: CONTACT_TEXT_PROPERTIES.accountName },
  SpouseName: { related: CONTACT_RELATED_TYPES.spouse },
  Assistant: { related: CONTACT_RELATED_TYPES.assistant },
  ManagerName: { related: CONTACT_RELATED_TYPES.manager },
} as const satisfies Record<string, { property: string } | { related: string }>;
export type ExtraField = keyof typeof EXTRA_STORE;
const EXTRA_FIELDS = Object.keys(EXTRA_STORE) as ExtraField[];

/** A stored contact: the card plus the vCard values outside it. */
export interface ContactItem {
  card: ContactCard;
  extras: Readonly<Record<ExtraField, string>>;
  children: readonly string[];
  /** The kind of each `card.phones` entry (same order; missing = none) — vcardPhoneKinds(). */
  phoneKinds: readonly ContactPhoneKind[];
}

type ListName = 'emails' | 'phones' | 'urls' | 'ims';

interface ListSlot {
  field: string;
  list: ListName;
  /** Entry type the slot shows (undefined = any). */
  type?: string;
  /** Type of an entry a client creates through the slot. */
  newType: string;
  /** Phone kind the slot stands for: it shows numbers of this kind first, its new numbers get it. */
  kind?: ContactPhoneKind;
  /** Only numbers of the slot's kind (no other number of its type moves into a free slot). */
  strict?: true;
}

const slot = (field: string, list: ListName, newType: string, type?: string, kind?: ContactPhoneKind, strict?: true): ListSlot =>
  ({ field, list, newType, ...(type ? { type } : {}), ...(kind !== undefined ? { kind } : {}), ...(strict ? { strict } : {}) });

export const LIST_SLOTS: readonly ListSlot[] = [
  slot('Email1', 'emails', 'other'), slot('Email2', 'emails', 'other'), slot('Email3', 'emails', 'other'),
  slot('BusinessPhone', 'phones', 'work', 'work'), slot('Business2Phone', 'phones', 'work', 'work'),
  slot('HomePhone', 'phones', 'home', 'home'), slot('Home2Phone', 'phones', 'home', 'home'),
  slot('MobilePhone', 'phones', 'mobile', 'mobile'), slot('PagerPhone', 'phones', 'pager', 'pager'),
  slot('BusinessFax', 'phones', 'fax', 'fax', 'work-fax'), slot('HomeFax', 'phones', 'fax', 'fax', 'home-fax'),
  slot('CompanyMainPhone', 'phones', 'other', 'other', 'company-main', true), slot('CarPhone', 'phones', 'other', 'other', 'car', true),
  slot('RadioPhone', 'phones', 'other', 'other', 'radio', true), slot('AssistantPhone', 'phones', 'other', 'other', 'assistant', true),
  slot('OtherPhone', 'phones', 'other', 'other', '', true),
  slot('WebPage', 'urls', 'work'), slot('ImAddress', 'ims', 'other'),
];

export const ADDRESS_SLOTS: ReadonlyArray<{ prefix: 'Work' | 'Home' | 'Other'; type: ContactAddressType }> = [
  { prefix: 'Work', type: 'work' }, { prefix: 'Home', type: 'home' }, { prefix: 'Other', type: 'other' },
];

/** Address field suffix → card field (the extended address has no MAPI property). */
export const ADDRESS_PARTS = [
  ['Street', 'street'], ['City', 'city'], ['State', 'region'], ['PostalCode', 'postalCode'], ['Country', 'country'], ['PostOfficeBox', 'poBox'],
] as const satisfies ReadonlyArray<readonly [string, (typeof ADDRESS_FIELDS)[number]]>;

const NAME_FIELDS = [
  ['GivenName', 'given'], ['MiddleName', 'middle'], ['Surname', 'family'], ['DisplayNamePrefix', 'prefix'], ['Generation', 'suffix'],
] as const satisfies ReadonlyArray<readonly [string, keyof ContactName]>;
const CARD_FIELDS = [
  ['Nickname', 'nickname'], ['CompanyName', 'company'], ['DepartmentName', 'department'], ['Title', 'jobTitle'],
  ['Birthday', 'birthday'], ['Anniversary', 'anniversary'], ['Notes', 'notes'],
] as const satisfies ReadonlyArray<readonly [string, keyof ContactCard]>;

/** Field → value: text, dates as the card spells them ("YYYY-MM-DD", "--MM-DD"), e-mail as the bare address. */
export type ContactView = Record<string, string>;

/** Every text field of the view (categories and children are lists of their own). */
export const VIEW_FIELDS: readonly string[] = [
  'DisplayName', 'FileAs', ...NAME_FIELDS.map(([f]) => f), ...CARD_FIELDS.map(([f]) => f), ...EXTRA_FIELDS,
  ...LIST_SLOTS.map((s) => s.field), ...ADDRESS_SLOTS.flatMap((a) => ADDRESS_PARTS.map(([p]) => `${a.prefix}Address${p}`)),
];

export const EMPTY_ITEM: ContactItem = {
  card: emptyContactCard(), extras: Object.fromEntries(EXTRA_FIELDS.map((e) => [e, ''])) as Record<ExtraField, string>, children: [], phoneKinds: [],
};

/** The item of a stored vCard. */
export function contactItemOf(vcard: string): ContactItem {
  const read = (e: ExtraField): string => {
    const at: { property: string } | { related: string } = EXTRA_STORE[e];
    return 'property' in at ? vcardText(vcard, at.property) : vcardRelated(vcard, at.related)[0] ?? '';
  };
  return {
    card: contactCardFromVcard(vcard),
    extras: Object.fromEntries(EXTRA_FIELDS.map((e) => [e, read(e)])) as Record<ExtraField, string>,
    children: vcardRelated(vcard, CONTACT_RELATED_TYPES.child),
    phoneKinds: vcardPhoneKinds(vcard),
  };
}

const kindOf = (item: ContactItem, list: ListName, n: number): ContactPhoneKind => (list === 'phones' ? item.phoneKinds[n] ?? '' : '');

interface SlotAssignment { lists: Map<string, number>; addresses: Map<string, number> }

function assignSlots(item: ContactItem): SlotAssignment {
  const { card } = item;
  const used: Record<ListName, Set<number>> = { emails: new Set(), phones: new Set(), urls: new Set(), ims: new Set() };
  const lists = new Map<string, number>();
  const take = (s: ListSlot, ofKind: boolean): void => {
    const i = card[s.list].findIndex((e, n) => !used[s.list].has(n) && (s.type === undefined || e.type === s.type)
      && (!ofKind || kindOf(item, s.list, n) === s.kind));
    if (i >= 0) { used[s.list].add(i); lists.set(s.field, i); }
  };
  // a kind slot shows a number of its kind first; a free non-strict one then any number of its type
  for (const s of LIST_SLOTS) take(s, s.kind !== undefined);
  for (const s of LIST_SLOTS) if (s.kind !== undefined && !s.strict && !lists.has(s.field)) take(s, false);
  const addresses = new Map<string, number>();
  for (const a of ADDRESS_SLOTS) {
    const i = card.addresses.findIndex((x) => x.type === a.type);
    if (i >= 0) addresses.set(a.prefix, i);
  }
  return { lists, addresses };
}

export function contactView(item: ContactItem): ContactView {
  const { card } = item;
  const view: ContactView = { DisplayName: card.displayName, FileAs: fileAsOf(card), ...item.extras };
  for (const [f, k] of NAME_FIELDS) view[f] = card.name[k];
  for (const [f, k] of CARD_FIELDS) view[f] = card[k];
  const slots = assignSlots(item);
  for (const s of LIST_SLOTS) {
    const i = slots.lists.get(s.field);
    view[s.field] = i === undefined ? '' : card[s.list][i]!.value;
  }
  for (const a of ADDRESS_SLOTS) {
    const i = slots.addresses.get(a.prefix);
    const address = i === undefined ? undefined : card.addresses[i];
    for (const [suffix, field] of ADDRESS_PARTS) view[`${a.prefix}Address${suffix}`] = address?.[field] ?? '';
  }
  return view;
}

/** What a client wants the contact to be: the stored view with its changes. */
export interface DesiredContact { view: ContactView; categories: string[]; children: string[] }

type Entry = { type: string; value: string };
type KindedEntry = { entry: Entry; kind: ContactPhoneKind };

function applyListSlots(item: ContactItem, name: ListName, slots: SlotAssignment, view: ContactView): KindedEntry[] {
  const out: Array<KindedEntry | null> = (item.card[name] as readonly Entry[]).map((e, n) => ({ entry: { ...e }, kind: kindOf(item, name, n) }));
  for (const s of LIST_SLOTS.filter((x) => x.list === name)) {
    const value = (view[s.field] ?? '').trim();
    const i = slots.lists.get(s.field);
    if (i !== undefined) out[i] = value ? { ...out[i]!, entry: { ...out[i]!.entry, value } } : null;
    else if (value) out.push({ entry: { type: s.newType, value }, kind: s.kind ?? '' });
  }
  return out.filter((e): e is KindedEntry => e !== null);
}

function applyAddressSlots(list: readonly ContactAddress[], slots: SlotAssignment, view: ContactView): ContactAddress[] {
  const out = list.map((a) => ({ ...a }));
  for (const a of ADDRESS_SLOTS) {
    const i = slots.addresses.get(a.prefix);
    const target = i === undefined ? emptyAddress(a.type) : out[i]!;
    for (const [suffix, field] of ADDRESS_PARTS) target[field] = view[`${a.prefix}Address${suffix}`] ?? '';
    // an address keeps its extended part; an emptied one is dropped by the card rules
    if (i === undefined) out.push(target);
  }
  return out;
}

/** Display name a card derives (name parts, else "file as", company, first e-mail, first phone). */
function derivedDisplayName(card: ContactCard): string {
  return displayNameFromParts(card.name) || card.fileAs.trim() || card.company.trim()
    || (card.emails[0]?.value ?? '') || (card.phones[0]?.value ?? '');
}

/** "File as": unchanged → as stored; empty or what the new card derives anyway → derived (''); else explicit. */
function fileAsOfClient(old: ContactCard, next: ContactCard, fileAs: string): string {
  if (fileAs === fileAsOf(old)) return old.fileAs;
  return fileAs === '' || fileAs === fileAsOf({ ...next, fileAs: '' }) ? '' : fileAs;
}

/**
 * The contact a client change asks for (`stored` = EMPTY_ITEM for a new one). A display name the
 * client changed is taken as it is; otherwise it follows the name parts unless it was set apart.
 */
export function buildContact(stored: ContactItem, desired: DesiredContact): ContactItem {
  const old = stored.card;
  const slots = assignSlots(stored);
  const v = desired.view;
  const name = { ...old.name };
  for (const [f, k] of NAME_FIELDS) name[k] = v[f] ?? '';
  const scalars = Object.fromEntries(CARD_FIELDS.map(([f, k]) => [k, v[f] ?? ''])) as Partial<ContactCard>;
  const phones = applyListSlots(stored, 'phones', slots, v);
  const lists = {
    emails: applyListSlots(stored, 'emails', slots, v).map((e) => e.entry) as ContactCard['emails'],
    phones: phones.map((e) => e.entry) as ContactCard['phones'],
    urls: applyListSlots(stored, 'urls', slots, v).map((e) => e.entry) as ContactCard['urls'],
    ims: applyListSlots(stored, 'ims', slots, v).map((e) => e.entry) as ContactCard['ims'],
    addresses: applyAddressSlots(old.addresses, slots, v),
  };
  const base: ContactCard = { ...old, ...scalars, ...lists, name, fileAs: '', categories: desired.categories };
  const withFileAs: ContactCard = { ...base, fileAs: fileAsOfClient(old, base, v['FileAs'] ?? '') };
  const nameSetApart = old.displayName.trim() !== '' && old.displayName.trim() !== derivedDisplayName(old);
  const clientName = (v['DisplayName'] ?? '').trim();
  const displayName = clientName !== old.displayName.trim() && clientName !== ''
    ? clientName : nameSetApart ? old.displayName : derivedDisplayName(withFileAs);
  const card = applyContactPatch(old, { ...withFileAs, displayName, name });
  const extras = Object.fromEntries(EXTRA_FIELDS.map((e) => [e, (v[e] ?? '').trim()])) as Record<ExtraField, string>;
  // (applyContactPatch drops no number here — empty ones were removed above — so the kinds stay in step)
  return { card, extras, children: desired.children, phoneKinds: phones.map((p) => p.kind) };
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The stored vCard with `item` written into it: only what differs from `stored` is rewritten. */
export function contactVcard(vcard: string, stored: ContactItem, item: ContactItem): string {
  let out = applyContactCard(vcard, item.card, { phoneKinds: item.phoneKinds });
  for (const e of EXTRA_FIELDS) {
    const value = item.extras[e];
    if (value === stored.extras[e]) continue;
    const at: { property: string } | { related: string } = EXTRA_STORE[e];
    if ('property' in at) out = setVcardText(out, at.property, value);
    else {
      // only the first related person of the type (the one the client saw)
      const rest = vcardRelated(out, at.related).slice(1);
      out = setVcardRelated(out, at.related, value ? [value, ...rest] : rest);
    }
  }
  if (!sameList(item.children, stored.children)) out = setVcardRelated(out, CONTACT_RELATED_TYPES.child, item.children);
  return out;
}
