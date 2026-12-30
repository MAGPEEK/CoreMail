// 10.12 BCP UX: shared components (SaveBar, ConfirmDialog, PageHeader links, sub-nav).
export const sharedUxDe = {
  savebar_one:             '1 ungespeicherte Änderung',
  savebar_many:            '{n} ungespeicherte Änderungen',
  savebar_discard:         'Verwerfen',
  unsaved_leave_title:     'Seite ohne Speichern verlassen?',
  unsaved_leave_message:   'Ihre ungespeicherten Änderungen gehen verloren.',
  unsaved_leave_confirm:   'Verlassen',
  unsaved_switch_title:    'Abschnitt ohne Speichern wechseln?',
  unsaved_switch_confirm:  'Wechseln',
  edit_under:              'Bearbeiten unter',
  advanced_section:        'Erweitert',
  hint_default:            'Standard',
  subnav_frequent:         'Häufig',
  subnav_advanced:         'Erweitert',
  list_capped_note:        'Es werden nur die ersten {n} Einträge angezeigt — bitte die Suche verwenden.',
};

export const sharedUxEn: Record<keyof typeof sharedUxDe, string> = {
  savebar_one:             '1 unsaved change',
  savebar_many:            '{n} unsaved changes',
  savebar_discard:         'Discard',
  unsaved_leave_title:     'Leave the page without saving?',
  unsaved_leave_message:   'Your unsaved changes will be lost.',
  unsaved_leave_confirm:   'Leave',
  unsaved_switch_title:    'Switch section without saving?',
  unsaved_switch_confirm:  'Switch',
  edit_under:              'Edit under',
  advanced_section:        'Advanced',
  hint_default:            'Default',
  subnav_frequent:         'Frequent',
  subnav_advanced:         'Advanced',
  list_capped_note:        'Only the first {n} entries are shown — please use the search.',
};
