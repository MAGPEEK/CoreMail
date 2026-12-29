import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, FolderOpen, Search, Users } from 'lucide-react';
import toast from 'react-hot-toast';
import { contactPath, itemIdFromPath } from '../lib/mailLinks.js';
import { api, downloadFile, fetchBlob } from '../api/client.js';
import { toastError } from '../lib/errors.js';
import { confirmDialog } from '../lib/confirm.js';
import { isVcardFile, vcardFileName } from '../lib/vcardFile.js';
import { oversizedAttachment } from '../lib/webmailFeatures.js';
import type { Contact } from '../api/types.js';
import { PageShell } from '../components/PageShell.js';
import { useUiStore } from '../store/ui.js';
import { useAuthStore } from '../store/auth.js';
import { useOwnProfile } from '../hooks/useUserPhoto.js';
import { formatRecipient } from '../lib/recipients.js';
import { contactPayload, emptyContactForm, formFromContact, type ContactDetail } from '../lib/contactForm.js';
import {
  expansionNotice, memberInput, recipientEntries,
  type ContactGroupDetail, type ContactGroupSummary, type GroupExpansion, type GroupMember,
} from '../lib/contactGroups.js';
import { categoriesAfterToggle, categoryOptions } from '../lib/itemCategories.js';
import {
  ALL_CONTACTS_VIEW, categoryCounts, contactInfoLines, countLabel, filterByCategory, isOwnContact, loadAllPages, primaryPhone, sortContacts, telHref,
  type ContactSortKey, type DirectoryEntry, type SidebarView,
} from '../lib/contactsList.js';
import { selectionFacts, type ContactsAction, type ContactsSelectionKind } from '../lib/contactsCommands.js';
import { useWebmailFeatures } from '../hooks/useWebmailFeatures.js';
import type { ContextMenuItem } from '../components/ContextMenu.js';
import { useCategoryDefs } from '../components/CategoryPicker.js';
import { ContactEditor } from '../components/contacts/ContactEditor.js';
import { ContactAvatar, ContactDetails } from '../components/contacts/ContactDetails.js';
import { VcardImportDialog } from '../components/contacts/VcardImportDialog.js';
import { ContactGroupDetails, ContactGroupEditor } from '../components/contacts/ContactGroupPanel.js';
import { PaneCard } from '../components/PaneCard.js';
import { ContactDetailActions, ContactsNewButton, ContactsSortButton, contactMenuItems } from '../components/contacts/ContactsCommands.js';
import { ContactsSidebar } from '../components/contacts/ContactsSidebar.js';
import { EntryList, type EntryRow } from '../components/contacts/EntryList.js';
import { DirectoryDetails } from '../components/contacts/DirectoryDetails.js';
import { QueryState } from '../components/QueryState.js';
import { fmt, useT } from '../i18n/useT.js';
import { queryView } from '../lib/queryView.js';

type Entry = { kind: 'contact' | 'group' | 'directory'; id: string };
type Selection = Entry | null;
type Mode = 'view' | 'edit' | 'new';
/** Phones show one pane at a time; from md on all three are side by side. */
type Pane = 'nav' | 'list' | 'detail';

const GAL_LIMIT = 200;
const CONTACT_PAGE = 500;

const VCF_PATH: Record<Entry['kind'], string> = { contact: '/contacts', group: '/contacts/groups', directory: '/contacts/gal' };
const vcfPath = (e: Entry): string => `${VCF_PATH[e.kind]}/${encodeURIComponent(e.id)}/vcf`;

/** Every own contact (the server pages the list). */
const loadAllContacts = (): Promise<Contact[]> =>
  loadAllPages((offset) => api.get<Contact[]>(`/contacts?limit=${CONTACT_PAGE}&offset=${offset}`), CONTACT_PAGE);

function viewTitle(view: SidebarView): string {
  if (view.kind === 'groups') return 'Ihre Kontaktlisten';
  if (view.kind === 'directory') return 'Globales Adressbuch';
  return view.category ?? 'Ihre Kontakte';
}

export function ContactsPage() {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const openCompose = useUiStore((s) => s.openCompose);
  const authEmail = useAuthStore((s) => s.email);
  const { data: profile } = useOwnProfile();
  const ownAddress = authEmail || profile?.email || '';
  const { features: { categories: categoriesAvailable }, content: { maxUploadBytes } } = useWebmailFeatures();
  const categoryDefs = useCategoryDefs();
  const [view, setView] = useState<SidebarView>(ALL_CONTACTS_VIEW);
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState<Selection>(null);
  const [mode, setMode] = useState<Mode>('view');
  const [newKind, setNewKind] = useState<'contact' | 'group'>('contact');
  const [sort, setSort] = useState<ContactSortKey>('given');
  const [pane, setPane] = useState<Pane>('list');
  const [importFiles, setImportFiles] = useState<File[] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // 9.4: /contacts/<id> shows the contact (shareable, back/forward)
  const linkedId = itemIdFromPath(location.pathname, '/contacts/');
  useEffect(() => {
    // an entry chosen in the list is selected already: "Bearbeiten" of its menu keeps the editor open
    if (linkedId && selection?.id !== linkedId) { setSelection({ kind: 'contact', id: linkedId }); setView(ALL_CONTACTS_VIEW); setMode('view'); setPane('detail'); }
  }, [linkedId]);

  const searching = search.trim().length >= 2;
  const allQuery = useQuery({
    queryKey: ['contacts', 'list', ''],
    queryFn: loadAllContacts,
    staleTime: 10_000,
  });
  const allContacts = allQuery.data;
  const foundQuery = useQuery({
    queryKey: ['contacts', 'list', search],
    queryFn: () => api.get<Contact[]>(`/contacts?q=${encodeURIComponent(search)}&limit=${CONTACT_PAGE}`),
    enabled: searching,
    staleTime: 10_000,
  });
  const foundContacts = foundQuery.data;
  const groupsQuery = useQuery({
    queryKey: ['contacts', 'groups'],
    queryFn: () => api.get<ContactGroupSummary[]>('/contacts/groups'),
    staleTime: 10_000,
  });
  const groups = groupsQuery.data;
  const directoryQuery = useQuery({
    queryKey: ['contacts', 'gal', search],
    queryFn: () => api.get<{ entries: DirectoryEntry[] }>(`/contacts/gal?limit=${GAL_LIMIT}${searching ? `&q=${encodeURIComponent(search)}` : ''}`),
    enabled: view.kind === 'directory',
    staleTime: 10_000,
  });
  const directory = directoryQuery.data;
  const contactId = selection?.kind === 'contact' ? selection.id : null;
  const groupId = selection?.kind === 'group' ? selection.id : null;
  const { data: contact } = useQuery({
    queryKey: ['contacts', 'detail', contactId],
    queryFn: () => api.get<ContactDetail>(`/contacts/${contactId!}`),
    enabled: !!contactId,
    retry: false,
    meta: { silentError: true }, // a deleted / foreign contact just shows nothing
  });
  const { data: group } = useQuery({
    queryKey: ['contacts', 'group', groupId],
    queryFn: () => api.get<ContactGroupDetail>(`/contacts/groups/${groupId!}`),
    enabled: !!groupId,
    retry: false,
    meta: { silentError: true },
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ['contacts'] });
  const fail = (err: Error) => toast.error(err.message);
  const leaveDetail = (id: string) => { if (selection?.id === id) { setSelection(null); setPane('list'); } };

  const saveContact = useMutation({
    mutationFn: (payload: Record<string, unknown>) => (mode === 'new'
      ? api.post<ContactDetail>('/contacts', payload)
      : api.put<ContactDetail>(`/contacts/${contactId!}`, payload)),
    onSuccess: (c) => {
      toast.success(mode === 'new' ? 'Kontakt erstellt' : 'Kontakt gespeichert');
      void refresh();
      setSelection({ kind: 'contact', id: c.id });
      setMode('view');
    },
    onError: fail,
  });
  // Toggles can follow each other faster than a save returns: the list is merged on the
  // newest known contact (cache, updated optimistically) and the saves run one after another.
  const detailKey = (id: string) => ['contacts', 'detail', id] as const;
  const assignCategories = useMutation({
    scope: { id: 'contact-categories' },
    mutationFn: ({ id, categories }: { id: string; categories: string[] }) => {
      const latest = qc.getQueryData<ContactDetail>(detailKey(id));
      if (!latest) throw new Error('Kontakt nicht geladen');
      return api.put<ContactDetail>(`/contacts/${id}`, contactPayload({ ...formFromContact(latest), categories }));
    },
    onMutate: ({ id, categories }) => {
      qc.setQueryData<ContactDetail>(detailKey(id), (c) => (c ? { ...c, categories } : c));
    },
    onError: fail,
    onSettled: () => {
      const pending = qc.isMutating({ predicate: (m) => m.options.scope?.id === 'contact-categories' });
      if (pending <= 1) void refresh();
    },
  });
  const deleteContact = useMutation({
    mutationFn: (id: string) => api.delete(`/contacts/${id}`),
    onSuccess: (_r, id) => { toast.success('Kontakt gelöscht'); void refresh(); leaveDetail(id); },
    onError: fail,
  });
  const saveGroup = useMutation({
    mutationFn: ({ name, members }: { name: string; members: GroupMember[] }) => {
      const body = { name, members: members.map(memberInput) };
      return mode === 'new'
        ? api.post<ContactGroupDetail>('/contacts/groups', body)
        : api.put<ContactGroupDetail>(`/contacts/groups/${groupId!}`, body);
    },
    onSuccess: (g) => {
      toast.success(mode === 'new' ? 'Kontaktliste erstellt' : 'Kontaktliste gespeichert');
      void refresh();
      setSelection({ kind: 'group', id: g.id });
      setMode('view');
    },
    onError: fail,
  });
  const deleteGroup = useMutation({
    mutationFn: (id: string) => api.delete(`/contacts/groups/${id}`),
    onSuccess: (_r, id) => { toast.success('Kontaktliste gelöscht'); void refresh(); leaveDetail(id); },
    onError: fail,
  });
  const sendToGroup = useMutation({
    mutationFn: (id: string) => api.get<GroupExpansion>(`/contacts/groups/${id}/expand`),
    onSuccess: (exp) => {
      const entries = recipientEntries(exp);
      if (entries.length === 0) { toast.error('Die Kontaktliste enthält keine E-Mail-Adressen.'); return; }
      openCompose({ mode: 'new', toAddrs: entries });
      navigate('/mail');
      const notice = expansionNotice(exp);
      if (notice) toast(notice);
    },
    onError: fail,
  });

  const mailTo = (name: string, address: string) => {
    openCompose({ mode: 'new', toAddrs: [formatRecipient(name, address)] });
    navigate('/mail');
  };

  const shareVcard = (entry: Entry, name: string) => {
    fetchBlob(vcfPath(entry)).then((blob) => {
      const file = new File([blob], vcardFileName(name), { type: 'text/vcard' });
      if (maxUploadBytes !== null && oversizedAttachment([file], maxUploadBytes)) {
        toast.error(fmt(t('compose_attachment_too_large'), { name: file.name, max: Math.max(1, Math.round(maxUploadBytes / 1024 / 1024)) }));
        return;
      }
      openCompose({ mode: 'new', subject: name, attachments: [file] });
      navigate('/mail');
    }).catch(toastError);
  };
  const saveVcard = (entry: Entry, name: string) => { downloadFile(vcfPath(entry), vcardFileName(name)).catch(toastError); };

  const pickImport = (files: File[]) => {
    const cards = files.filter(isVcardFile);
    if (cards.length > 0) setImportFiles(cards); else toast.error(t('vcf_only'));
  };

  // ── Lists of the middle pane ────────────────────────────────────────────────
  const ownContacts = useMemo(() => (allContacts ?? []).filter(isOwnContact), [allContacts]);
  const shownContacts = useMemo(() => {
    const base = searching ? (foundContacts ?? []).filter(isOwnContact) : ownContacts;
    return sortContacts(filterByCategory(base, view.kind === 'contacts' ? view.category : null), sort);
  }, [searching, foundContacts, ownContacts, view, sort]);
  const categories = useMemo(() => categoryCounts(ownContacts), [ownContacts]);
  const q = search.trim().toLowerCase();
  const shownGroups = (groups ?? []).filter((g) => !searching || g.name.toLowerCase().includes(q));
  const directoryEntries = directory?.entries ?? [];

  const rows: EntryRow[] = view.kind === 'groups'
    ? shownGroups.map((g) => ({
      id: g.id, name: g.name, info: [countLabel(g.memberCount, 'Mitglied', 'Mitglieder')],
      avatar: <span className="w-9 h-9 rounded-full bg-accent flex items-center justify-center text-white shrink-0" aria-hidden="true"><Users size={15} /></span>,
    }))
    : view.kind === 'directory'
      ? directoryEntries.map((e) => ({
        id: e.id, name: e.displayName, info: [e.email],
        avatar: <ContactAvatar name={e.displayName} email={e.email} className="w-9 h-9 text-xs" />,
      }))
      : shownContacts.map((c) => ({
        id: c.id, name: c.displayName, info: contactInfoLines(c),
        avatar: <ContactAvatar name={c.displayName} email={c.email} className="w-9 h-9 text-xs" />,
      }));
  const emptyText = view.kind === 'groups'
    ? (searching ? t('pim_groups_none_found') : t('pim_groups_empty'))
    : view.kind === 'directory' ? t('pim_directory_empty') : (searching ? t('pim_contacts_none_found') : t('pim_contacts_empty'));
  // the query behind the middle list: its loading / error / empty state (QueryState)
  const listQuery = view.kind === 'groups' ? groupsQuery : view.kind === 'directory' ? directoryQuery : searching ? foundQuery : allQuery;
  const listState = queryView(listQuery, rows.length);
  const directoryCapped = view.kind === 'directory' && directoryEntries.length >= GAL_LIMIT;
  const rowKind: 'contact' | 'group' | 'directory' = view.kind === 'groups' ? 'group' : view.kind === 'directory' ? 'directory' : 'contact';

  // ── Navigation / selection ──────────────────────────────────────────────────
  const changeView = (next: SidebarView) => {
    setView(next); setSelection(null); setMode('view'); setPane('list');
    if (linkedId) navigate('/contacts');
  };
  const select = (id: string) => {
    setSelection({ kind: rowKind, id }); setMode('view'); setPane('detail');
    if (rowKind === 'contact') navigate(contactPath(id));
    else if (linkedId) navigate('/contacts');
  };
  const startNew = (kind: 'contact' | 'group') => {
    if (kind === 'group') { if (view.kind !== 'groups') setView({ kind: 'groups' }); }
    else if (view.kind !== 'contacts') setView(ALL_CONTACTS_VIEW);
    setSelection(null); setNewKind(kind); setMode('new'); setPane('detail');
    if (linkedId) navigate('/contacts');
  };
  const cancel = () => { setMode('view'); if (!selection) setPane('list'); };

  // ── Commands ────────────────────────────────────────────────────────────────
  const directoryEntry = selection?.kind === 'directory' ? directoryEntries.find((e) => e.id === selection.id) ?? null : null;
  const loadedContact = contact && contact.id === contactId ? contact : null;
  const loadedGroup = group && group.id === groupId ? group : null;
  const contactForm = loadedContact ? formFromContact(loadedContact) : null;
  const contactAddress = contactForm?.emails.find((e) => e.value.trim())?.value ?? null;
  const kind: ContactsSelectionKind = selection?.kind ?? 'none';
  const commandSelection = selectionFacts({
    kind,
    editing: mode !== 'view',
    hasRecipients: kind === 'contact' ? !!contactAddress : kind === 'group' ? (loadedGroup?.members.length ?? 0) > 0 : !!directoryEntry,
    phone: loadedContact ? primaryPhone({ ...loadedContact, phones: contactForm?.phones ?? [] }) : null,
    categoriesAvailable,
  });

  const selectedName = loadedContact?.displayName ?? loadedGroup?.name ?? directoryEntry?.displayName ?? '';
  // deleting is final: there is no trash for contacts
  const remove = async (entry: Entry) => {
    const name = rows.find((r) => r.id === entry.id)?.name ?? selectedName;
    if (!(await confirmDialog({ title: fmt(t('pim_contact_delete_title'), { name }), message: t('pim_contact_delete_body'), confirmLabel: t('confirm_delete') }))) return;
    if (entry.kind === 'contact') deleteContact.mutate(entry.id);
    else if (entry.kind === 'group') deleteGroup.mutate(entry.id);
  };
  const handlers: Record<ContactsAction, () => void> = {
    newContact: () => startNew('contact'),
    newGroup: () => startNew('group'),
    importFile: () => fileInput.current?.click(),
    open: () => undefined, // right-click menu only (rowMenu)
    share: () => { if (selection && selectedName) shareVcard(selection, selectedName); },
    saveVcard: () => { if (selection && selectedName) saveVcard(selection, selectedName); },
    edit: () => setMode('edit'),
    delete: () => { if (selection) void remove(selection); },
    mail: () => {
      if (selection?.kind === 'group') sendToGroup.mutate(selection.id);
      else if (selection?.kind === 'directory' && directoryEntry) mailTo(directoryEntry.displayName, directoryEntry.email);
      else if (loadedContact && contactAddress) mailTo(loadedContact.displayName, contactAddress);
    },
    call: () => { if (commandSelection.phone) window.location.href = telHref(commandSelection.phone); },
    categorize: () => undefined, // opens its menu (categoryMenu)
    sortGiven: () => setSort('given'),
    sortFamily: () => setSort('family'),
  };

  const categoryMenu = (id = contactId, listed: string[] = contactForm?.categories ?? []): ContextMenuItem[] => {
    const newest = (): string[] | undefined => {
      const latest = id ? qc.getQueryData<ContactDetail>(detailKey(id)) : undefined;
      return latest ? formFromContact(latest).categories : undefined;
    };
    const current = newest() ?? listed;
    const options = categoryOptions(categoryDefs, current);
    if (options.length === 0) return [{ label: 'Noch keine Kategorien', disabled: true }];
    return options.map((o) => ({
      label: o.name,
      checked: current.some((n) => n.toLowerCase() === o.name.toLowerCase()),
      onClick: () => {
        if (!id) return;
        // the save sends the whole contact: a row that is not open is loaded first
        qc.fetchQuery({ queryKey: detailKey(id), queryFn: () => api.get<ContactDetail>(`/contacts/${id}`), staleTime: 10_000 })
          .then(() => assignCategories.mutate({ id, categories: categoriesAfterToggle(newest(), current, o.name) })).catch(toastError);
      },
    }));
  };

  /** Right-click menu of a list row: acts on that row, whatever is selected. */
  const rowMenu = (id: string): ContextMenuItem[] => {
    const entry: Entry = { kind: rowKind, id };
    const own = rowKind === 'contact' ? shownContacts.find((c) => c.id === id) : undefined;
    const listed = rowKind === 'directory' ? directoryEntries.find((e) => e.id === id) : own;
    const list = rowKind === 'group' ? shownGroups.find((g) => g.id === id) : undefined;
    const name = listed?.displayName ?? list?.name ?? '';
    const facts = selectionFacts({
      kind: rowKind, editing: mode !== 'view', categoriesAvailable, hasRecipients: list ? list.memberCount > 0 : !!listed?.email,
    });
    return contactMenuItems(facts, (action) => {
      if (action === 'open') select(id);
      else if (action === 'edit') { select(id); setMode('edit'); }
      else if (action === 'share') shareVcard(entry, name);
      else if (action === 'saveVcard') saveVcard(entry, name);
      else if (action === 'delete') void remove(entry);
      else if (action === 'mail') { if (list) sendToGroup.mutate(id); else if (listed) mailTo(name, listed.email); }
    }, () => categoryMenu(id, own?.categories ?? []));
  };

  const renderPanel = () => {
    if (mode === 'new') {
      return newKind === 'contact'
        ? <ContactEditor key="new" title="Neuer Kontakt" initial={emptyContactForm()} saving={saveContact.isPending} onSave={(p) => saveContact.mutate(p)} onCancel={cancel} />
        : <ContactGroupEditor key="new-group" initial={null} saving={saveGroup.isPending} onSave={(name, members) => saveGroup.mutate({ name, members })} onCancel={cancel} />;
    }
    if (loadedContact) {
      return mode === 'edit'
        ? <ContactEditor key={loadedContact.id} title="Kontakt bearbeiten" initial={formFromContact(loadedContact)} saving={saveContact.isPending} onSave={(p) => saveContact.mutate(p)} onCancel={cancel} />
        : <ContactDetails contact={loadedContact} />;
    }
    if (loadedGroup) {
      return mode === 'edit'
        ? <ContactGroupEditor key={loadedGroup.id} initial={loadedGroup} saving={saveGroup.isPending} onSave={(name, members) => saveGroup.mutate({ name, members })} onCancel={cancel} />
        : <ContactGroupDetails group={loadedGroup} />;
    }
    if (directoryEntry) return <DirectoryDetails entry={directoryEntry} />;
    return (
      <div className="flex items-center justify-center text-fg-subtle text-sm h-full p-6 text-center">
        {view.kind === 'groups' ? 'Kontaktliste auswählen oder neu erstellen' : view.kind === 'directory' ? 'Eintrag auswählen' : 'Kontakt auswählen oder neu erstellen'}
      </div>
    );
  };

  const show = (p: Pane) => (pane === p ? 'flex' : 'hidden md:flex');
  const searchLabel = view.kind === 'groups' ? 'Kontaktlisten durchsuchen' : view.kind === 'directory' ? 'Globales Adressbuch durchsuchen' : 'Kontakte durchsuchen';
  return (
    // 10.7: no ribbon — "Neu" in the folder card, search + sort in the list header, the action row in the details
    <PageShell title="Kontakte" header={false} bodyCard={false} bodyClassName="md:gap-2">
      <PaneCard label="Kontaktordner" className={`${show('nav')} flex-1 md:flex-none md:w-60 shrink-0`}>
        <div className="shrink-0 px-2 pt-2 coremail-no-print"><ContactsNewButton handlers={handlers} /></div>
        <ContactsSidebar
          address={ownAddress} view={view} onView={changeView}
          contactCount={ownContacts.length} groupCount={groups?.length ?? 0} categories={categories}
        />
      </PaneCard>

      <PaneCard label={viewTitle(view)} className={`${show('list')} flex-1 md:flex-none md:w-[26rem] shrink-0`}>
        <div className="p-3 border-b border-line flex items-center gap-2">
          <button type="button" className="btn-ghost p-1.5 md:hidden shrink-0" aria-label="Ordner anzeigen" onClick={() => setPane('nav')}>
            <FolderOpen size={16} aria-hidden="true" />
          </button>
          <h2 className="text-sm font-semibold text-fg truncate shrink-0 max-w-[40%]">{viewTitle(view)}</h2>
          <div className="relative flex-1 min-w-0">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} className="input pl-8 text-xs" aria-label={searchLabel} placeholder="Suchen…" />
          </div>
          {view.kind === 'contacts' && <ContactsSortButton sort={sort} handlers={handlers} />}
        </div>
        <div
          className="flex flex-col flex-1 min-h-0"
          onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
          onDrop={(e) => {
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault(); // never let the browser open the dropped file
            pickImport([...e.dataTransfer.files]);
          }}
        >
        {listState === 'data'
          ? <EntryList label={viewTitle(view)} rows={rows} selectedId={selection?.kind === rowKind ? selection.id : null} onSelect={select} menu={rowMenu} empty={emptyText} />
          : <QueryState view={listState} onRetry={() => { void listQuery.refetch(); }} emptyText={emptyText}
              emptyAction={view.kind === 'directory' || searching ? undefined
                : view.kind === 'groups' ? { label: t('pim_group_new'), onClick: () => startNew('group') }
                : { label: t('pim_contact_new'), onClick: () => startNew('contact') }} />}
        </div>
        {directoryCapped && <p role="status" className="shrink-0 px-4 py-2 border-t border-line text-xs text-fg-subtle">{fmt(t('pim_directory_capped'), { n: GAL_LIMIT })}</p>}
      </PaneCard>

      <PaneCard label="Details" className={`${show('detail')} flex-1`}>
        <div className="md:hidden border-b border-line p-2">
          <button type="button" className="btn-ghost text-xs flex items-center gap-1" onClick={() => { setMode('view'); setPane('list'); }}>
            <ArrowLeft size={14} aria-hidden="true" /> Zurück zur Liste
          </button>
        </div>
        {mode === 'view' && selection && <ContactDetailActions selection={commandSelection} handlers={handlers} categoryMenu={() => categoryMenu()} />}
        <div className="flex-1 overflow-y-auto">{renderPanel()}</div>
      </PaneCard>
      <input ref={fileInput} type="file" accept=".vcf,text/vcard,text/x-vcard" multiple hidden
        onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; if (files.length > 0) pickImport(files); }} />
      {importFiles && <VcardImportDialog source={{ kind: 'files', files: importFiles }} onClose={() => setImportFiles(null)} />}
    </PageShell>
  );
}
