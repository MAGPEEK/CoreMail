import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeKey, isEditableTarget, createShortcutMatcher, keysFor, ariaKeyShortcuts,
  displayKeys, SHORTCUT_SETS, ACTION_GROUP, RESERVED_BROWSER_KEYS, isSendCombo, isMacPlatform, type KeyLike, type MatchResult,
} from './shortcuts.ts';

const action = (r: MatchResult) => (r && r.kind === 'action' ? r.action : r?.kind ?? null);
const input = { tagName: 'INPUT', type: 'text' };
const div = { tagName: 'DIV', isContentEditable: false, closest: () => null };

test('normalizeKey: letters, shift, ctrl/meta, symbols, named keys', () => {
  assert.equal(normalizeKey({ key: 'r' }), 'r');
  assert.equal(normalizeKey({ key: 'I', shiftKey: true }), 'shift+i');
  assert.equal(normalizeKey({ key: 'R', ctrlKey: true, shiftKey: true }), 'ctrl+shift+r');
  assert.equal(normalizeKey({ key: 'n', metaKey: true }), 'ctrl+n');
  // symbols are matched by the produced character, shift ignored
  assert.equal(normalizeKey({ key: '#', shiftKey: true }), '#');
  assert.equal(normalizeKey({ key: '?', shiftKey: true }), '?');
  assert.equal(normalizeKey({ key: 'Delete', shiftKey: true }), 'shift+delete');
  assert.equal(normalizeKey({ key: 'Enter', ctrlKey: true }), 'ctrl+enter');
  assert.equal(normalizeKey({ key: 'Shift', shiftKey: true }), null);
  assert.equal(normalizeKey({ key: 'Control', ctrlKey: true }), null);
});

test('isEditableTarget: inputs, textareas, selects, contenteditable; not checkboxes/buttons', () => {
  assert.equal(isEditableTarget(input), true);
  assert.equal(isEditableTarget({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isEditableTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isEditableTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableTarget({ tagName: 'SELECT' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'P', closest: (s: string) => (s.includes('contenteditable') ? {} : null) }), true);
  assert.equal(isEditableTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isEditableTarget(div), false);
  assert.equal(isEditableTarget(null), false);
});

test('matcher ignores keys typed into inputs and editors — except Ctrl+Enter', () => {
  const m = createShortcutMatcher();
  const o = { set: 'coremail' as const, context: 'mail' as const };
  for (const target of [input, { tagName: 'TEXTAREA' }, { tagName: 'DIV', isContentEditable: true }]) {
    assert.equal(m.match({ key: 'r', target }, o), null);
    assert.equal(m.match({ key: '#', target }, o), null);
    assert.equal(m.match({ key: 'Delete', target }, o), null);
    assert.equal(m.match({ key: 'g', target }, o), null, 'no sequence starts while typing');
    assert.equal(action(m.match({ key: 'Enter', ctrlKey: true, target }, o)), 'compose.send');
  }
  assert.equal(action(m.match({ key: 'r', target: div }, o)), 'mail.reply');
  assert.equal(m.match({ key: 'x', isComposing: true, target: div }, o), null, 'IME composition');
});

test('g-sequences: g then key within the timeout; timeout and unknown second keys cancel', () => {
  let t = 1000;
  const m = createShortcutMatcher({ timeoutMs: 1500, now: () => t });
  const o = { set: 'gmail' as const, context: 'mail' as const };
  const press = (key: string, extra: Partial<KeyLike> = {}) => m.match({ key, target: div, ...extra }, o);

  assert.deepEqual(press('g'), { kind: 'pending', prefix: 'g' });
  assert.equal(m.pendingPrefix, 'g');
  t += 500;
  assert.equal(action(press('i')), 'go.inbox');
  assert.equal(m.pendingPrefix, null);

  for (const [k, a] of [['s', 'go.flagged'], ['t', 'go.sent'], ['d', 'go.drafts'], ['a', 'go.all'], ['c', 'go.contacts']] as const) {
    press('g');
    assert.equal(action(press(k)), a);
  }

  // timeout: "i" alone afterwards is not go.inbox (and i has no single binding)
  press('g');
  t += 2000;
  assert.equal(m.pendingPrefix, null);
  assert.equal(press('i'), null);

  // an unknown second key cancels the sequence and is swallowed
  press('g');
  assert.equal(press('q'), null);
  assert.equal(action(press('r')), 'mail.reply', 'next key is matched normally again');

  // typing into an input aborts a pending sequence
  press('g');
  assert.equal(m.match({ key: 'i', target: input }, o), null);
  assert.equal(press('i'), null);
});

test('sets: Gmail keys in both; Ctrl extras only in the CoreMail default', () => {
  const gm = createShortcutMatcher();
  const cm = createShortcutMatcher();
  const mail = (set: 'gmail' | 'coremail') => ({ set, context: 'mail' as const });
  const ev = (key: string, extra: Partial<KeyLike> = {}): KeyLike => ({ key, target: div, ...extra });

  for (const [k, a] of [['c', 'compose.new'], ['e', 'mail.archive'], ['#', 'mail.delete'], ['!', 'mail.spam'],
    ['s', 'mail.flag'], ['v', 'mail.move'], ['z', 'undo'], ['j', 'mail.next'], ['k', 'mail.prev'],
    ['o', 'mail.open'], ['u', 'mail.back'], ['x', 'mail.select'],
    ['p', 'mail.prevInConversation'], ['/', 'search'], ['?', 'help'], ['Delete', 'mail.delete']] as const) {
    assert.equal(action(gm.match(ev(k), mail('gmail'))), a, `gmail ${k}`);
    assert.equal(action(cm.match(ev(k), mail('coremail'))), a, `coremail ${k}`);
  }
  assert.equal(action(gm.match(ev('I', { shiftKey: true }), mail('gmail'))), 'mail.markRead');
  assert.equal(action(gm.match(ev('U', { shiftKey: true }), mail('gmail'))), 'mail.markUnread');
  assert.equal(action(gm.match(ev('Delete', { shiftKey: true }), mail('gmail'))), 'mail.deletePermanent');

  assert.equal(action(cm.match(ev('n', { ctrlKey: true }), mail('coremail'))), 'compose.new');
  assert.equal(action(cm.match(ev('F', { ctrlKey: true, shiftKey: true }), mail('coremail'))), 'mail.forward');
  assert.equal(gm.match(ev('r', { ctrlKey: true }), mail('gmail')), null, 'Ctrl+R stays browser reload in the Gmail set');
});

test('8.1: browser find/reload/view-source are never taken over (Ctrl and ⌘), ⌘ not bound for Ctrl-only keys', () => {
  const m = createShortcutMatcher();
  const ev = (key: string, mods: Partial<KeyLike> = {}): KeyLike => ({ key, target: div, ...mods });
  for (const set of ['coremail', 'gmail'] as const) {
    for (const ctx of ['mail', 'calendar', 'other'] as const) {
      for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
        for (const [key, shift] of [['f', false], ['r', false], ['R', true], ['u', false]] as const) {
          assert.equal(m.match(ev(key, { ...mod, shiftKey: shift }), { set, context: ctx }), null, `${set}/${ctx} ${JSON.stringify(mod)} ${key}`);
        }
      }
    }
    for (const b of SHORTCUT_SETS[set]) assert.ok(!RESERVED_BROWSER_KEYS.includes(b.keys), `${set} binds ${b.keys}`);
  }
  const cm = { set: 'coremail' as const, context: 'mail' as const };
  // Ctrl+Shift+F forwards, ⌘⇧F (macOS fullscreen) does not; same for ⌘Q / ⌘⇧V
  assert.equal(action(m.match(ev('F', { ctrlKey: true, shiftKey: true }), cm)), 'mail.forward');
  assert.equal(m.match(ev('F', { metaKey: true, shiftKey: true }), cm), null);
  assert.equal(m.match(ev('q', { metaKey: true }), cm), null);
  assert.equal(m.match(ev('V', { metaKey: true, shiftKey: true }), cm), null);
  // Gmail-style single letters stay
  assert.equal(action(m.match(ev('r'), cm)), 'mail.reply');
  assert.equal(action(m.match(ev('a'), cm)), 'mail.replyAll');
  assert.equal(action(m.match(ev('f'), cm)), 'mail.forward');
  assert.deepEqual(displayKeys('ctrl+shift+f', true, true), [['⌃', '⇧', 'F']]);
  assert.deepEqual(displayKeys('ctrl+z', true), [['⌘', 'Z']]);
});

test('contexts: calendar keys win in the calendar, mail keys are inactive elsewhere', () => {
  const m = createShortcutMatcher();
  const cal = { set: 'coremail' as const, context: 'calendar' as const };
  const ev = (key: string): KeyLike => ({ key, target: div });
  assert.equal(action(m.match(ev('c'), cal)), 'calendar.new');
  assert.equal(action(m.match(ev('t'), cal)), 'calendar.today');
  assert.equal(action(m.match(ev('d'), cal)), 'calendar.day');
  assert.equal(action(m.match(ev('w'), cal)), 'calendar.week');
  assert.equal(action(m.match(ev('m'), cal)), 'calendar.month');
  assert.equal(m.match(ev('r'), cal), null);
  assert.equal(action(m.match(ev('z'), cal)), 'undo');
  assert.equal(action(m.match(ev('c'), { set: 'coremail', context: 'other' })), 'compose.new');
});

test('Enter on a focused button keeps its native meaning', () => {
  const m = createShortcutMatcher();
  const o = { set: 'gmail' as const, context: 'mail' as const };
  assert.equal(m.match({ key: 'Enter', target: { tagName: 'BUTTON' } }, o), null);
  assert.equal(m.match({ key: 'Enter', target: { tagName: 'DIV', getAttribute: (n: string) => (n === 'role' ? 'button' : null) } }, o), null);
  assert.equal(action(m.match({ key: 'Enter', target: div }, o)), 'mail.open');
});

test('10.18.0: new mail is N / Alt+N in the CoreMail set (Ctrl+N works but is not advertised); the alternative set keeps n', () => {
  const ev = (key: string, extra: Partial<KeyLike> = {}): KeyLike => ({ key, target: div, ...extra });
  for (const context of ['mail', 'calendar', 'other'] as const) {
    const m = createShortcutMatcher();
    const o = { set: 'coremail' as const, context };
    assert.equal(action(m.match(ev('n'), o)), 'compose.new', `n in ${context}`);
    assert.notEqual(action(m.match(ev('N', { shiftKey: true }), o)), 'compose.new', 'Shift+N is not new mail');
    assert.equal(action(m.match(ev('n', { altKey: true, code: 'KeyN' }), o)), 'compose.new', `Alt+N in ${context}`);
    // macOS: Option+N produces a dead key, the physical key still counts
    assert.equal(action(m.match(ev('Dead', { altKey: true, code: 'KeyN' }), o)), 'compose.new', `⌥N in ${context}`);
    assert.equal(action(m.match(ev('n', { ctrlKey: true }), o)), 'compose.new', 'Ctrl+N when the browser passes it on');
    assert.equal(action(m.match(ev('n', { metaKey: true }), o)), 'compose.new');
    assert.equal(m.match(ev('n', { target: input }), o), null, 'typing n in a field');
  }
  assert.deepEqual(keysFor('coremail', 'compose.new'), ['c', 'n', 'alt+n'], 'help + aria list no Ctrl+N');
  assert.equal(ariaKeyShortcuts('coremail', 'compose.new'), 'C N Alt+N');
  assert.ok(SHORTCUT_SETS.coremail.some((b) => b.keys === 'ctrl+n' && b.unlisted));
  // "next in conversation" moves to Shift+N in the CoreMail set (mail view only), p stays previous
  const cm = createShortcutMatcher();
  assert.equal(action(cm.match(ev('N', { shiftKey: true }), { set: 'coremail', context: 'mail' })), 'mail.nextInConversation');
  assert.equal(action(cm.match(ev('p'), { set: 'coremail', context: 'mail' })), 'mail.prevInConversation');
  assert.equal(cm.match(ev('N', { shiftKey: true }), { set: 'coremail', context: 'calendar' }), null);
  assert.deepEqual(keysFor('coremail', 'mail.nextInConversation'), ['shift+n']);
  const gm = createShortcutMatcher();
  assert.equal(action(gm.match(ev('n'), { set: 'gmail', context: 'mail' })), 'mail.nextInConversation');
  assert.deepEqual(keysFor('gmail', 'compose.new'), ['c']);
});

test('10.18.0: Alt+N also while typing and inside compose, but not on a Mac (⌥N types ñ)', () => {
  const ev = (key: string, extra: Partial<KeyLike> = {}): KeyLike => ({ key, target: div, ...extra });
  const altN = (target: unknown) => ev('n', { altKey: true, code: 'KeyN', target });
  const editor = { tagName: 'DIV', isContentEditable: true };
  for (const set of ['coremail'] as const) {
    const m = createShortcutMatcher();
    for (const target of [input, editor]) {
      assert.equal(action(m.match(altN(target), { set, context: 'mail' })), 'compose.new', 'Windows/Linux: Alt+N in a field');
      assert.equal(m.match(altN(target), { set, context: 'mail', mac: true }), null, 'Mac: ⌥N stays typing');
    }
    // the compose area counts as typing, even on a compose button
    const compose = { set, context: 'mail' as const, inCompose: true };
    assert.equal(action(m.match(altN(div), compose)), 'compose.new');
    assert.equal(m.match(altN(div), { ...compose, mac: true }), null);
    assert.equal(m.match(ev('n', { target: div }), compose), null, 'plain N never fires inside compose');
    assert.equal(m.match(ev('r', { target: div }), compose), null);
    assert.equal(m.match(ev('g', { target: div }), compose), null);
    assert.equal(action(m.match(ev('Enter', { ctrlKey: true, target: editor }), compose)), 'compose.send');
    // outside fields ⌥N still works on a Mac (physical key)
    assert.equal(action(m.match(ev('Dead', { altKey: true, code: 'KeyN' }), { set, context: 'mail', mac: true })), 'compose.new');
  }
  assert.equal(createShortcutMatcher().match(altN(input), { set: 'gmail', context: 'mail' }), null, 'Gmail set has no Alt+N');
});

test('isMacPlatform: client hint, platform, user agent', () => {
  assert.equal(isMacPlatform({ userAgentData: { platform: 'macOS' } }), true);
  assert.equal(isMacPlatform({ userAgentData: { platform: 'Windows' }, platform: 'MacIntel' }), false, 'client hint wins');
  assert.equal(isMacPlatform({ platform: 'MacIntel' }), true);
  assert.equal(isMacPlatform({ platform: 'iPad' }), true);
  assert.equal(isMacPlatform({ platform: 'Win32' }), false);
  assert.equal(isMacPlatform({ platform: 'Linux x86_64' }), false);
  assert.equal(isMacPlatform({ platform: '', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' }), true);
  assert.equal(isMacPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), false);
  assert.equal(isMacPlatform(undefined), false);
});

test('normalizeKey: Alt+letter falls back to the physical key only when no letter is produced', () => {
  assert.equal(normalizeKey({ key: 'n', altKey: true, code: 'KeyN' }), 'alt+n');
  assert.equal(normalizeKey({ key: 'Dead', altKey: true, code: 'KeyN' }), 'alt+n');
  assert.equal(normalizeKey({ key: 'ø', altKey: true, code: 'KeyO' }), 'alt+o');
  // a letter on another layout (Dvorak: physical L types n) keeps the letter
  assert.equal(normalizeKey({ key: 'n', altKey: true, code: 'KeyL' }), 'alt+n');
  assert.equal(normalizeKey({ key: 'Dead' }), null, 'a dead key without Alt stays ignored');
  assert.equal(normalizeKey({ key: 'Alt', altKey: true, code: 'AltLeft' }), null);
});

test('isSendCombo: Ctrl+Enter and ⌘+Enter, nothing else', () => {
  assert.equal(isSendCombo({ key: 'Enter', ctrlKey: true }), true);
  assert.equal(isSendCombo({ key: 'Enter', metaKey: true }), true);
  assert.equal(isSendCombo({ key: 'Enter', ctrlKey: true, shiftKey: true }), true);
  assert.equal(isSendCombo({ key: 'Enter' }), false);
  assert.equal(isSendCombo({ key: 'Enter', shiftKey: true }), false);
  assert.equal(isSendCombo({ key: 'Enter', ctrlKey: true, altKey: true }), false, 'AltGr / Ctrl+Alt');
  assert.equal(isSendCombo({ key: 'Enter', ctrlKey: true, isComposing: true }), false, 'IME composition');
  assert.equal(isSendCombo({ key: 'm', ctrlKey: true }), false);
});

test('help/aria helpers', () => {
  assert.deepEqual(keysFor('coremail', 'mail.reply'), ['r']);
  assert.equal(ariaKeyShortcuts('coremail', 'mail.forward'), 'F Control+Shift+F');
  assert.equal(ariaKeyShortcuts('gmail', 'go.inbox'), undefined, 'sequences are not expressible');
  assert.deepEqual(displayKeys('g i'), [['G'], ['I']]);
  assert.deepEqual(displayKeys('ctrl+shift+r'), [['Ctrl', 'Shift', 'R']]);
  assert.deepEqual(displayKeys('ctrl+enter', true), [['⌘', 'Enter']]);
  // every bound action has a help group; no duplicate key in the same context
  for (const set of ['gmail', 'coremail'] as const) {
    const seen = new Set<string>();
    for (const b of SHORTCUT_SETS[set]) {
      assert.ok(ACTION_GROUP[b.action], b.action);
      const k = `${b.keys}|${(b.contexts ?? ['*']).join(',')}`;
      assert.ok(!seen.has(k), `duplicate ${k} in ${set}`);
      seen.add(k);
    }
  }
});

test('tasks page (10.19): N adds a task, arrows move, Enter opens, Ctrl+Enter toggles, Delete deletes, Esc closes', () => {
  for (const set of ['coremail', 'gmail'] as const) {
    const m = createShortcutMatcher();
    const o = { set, context: 'tasks' as const };
    assert.equal(action(m.match({ key: 'n', target: div }, o)), 'tasks.add', `${set}: N is quick add here`);
    assert.equal(action(m.match({ key: 'ArrowDown', target: div }, o)), 'tasks.next');
    assert.equal(action(m.match({ key: 'ArrowUp', target: div }, o)), 'tasks.prev');
    assert.equal(action(m.match({ key: 'Enter', target: div }, o)), 'tasks.open');
    assert.equal(action(m.match({ key: 'Enter', metaKey: true, target: div }, o)), 'tasks.toggle', 'Cmd+Enter on a Mac');
    assert.equal(action(m.match({ key: 'Enter', ctrlKey: true, target: input }, o)), 'tasks.toggle', 'also while typing');
    assert.equal(action(m.match({ key: 'Delete', target: div }, o)), 'tasks.delete');
    assert.equal(action(m.match({ key: 'Escape', target: div }, o)), 'tasks.close');
    assert.equal(m.match({ key: 'n', target: input }, o), null, 'typing a task title is not a shortcut');
    assert.equal(m.match({ key: 'Delete', target: input }, o), null);
    assert.equal(m.match({ key: 'Enter', target: { tagName: 'BUTTON' } }, o), null, 'Enter on a button stays native');
  }
  // the mail page keeps its own N
  assert.equal(action(createShortcutMatcher().match({ key: 'n', target: div }, { set: 'coremail', context: 'mail' })), 'compose.new');
  assert.equal(action(createShortcutMatcher().match({ key: 'N', shiftKey: true, target: div }, { set: 'coremail', context: 'mail' })), 'mail.nextInConversation');
  assert.equal(action(createShortcutMatcher().match({ key: 'n', target: div }, { set: 'gmail', context: 'mail' })), 'mail.nextInConversation');
  // outside the tasks page the task keys do nothing
  assert.equal(action(createShortcutMatcher().match({ key: 'Delete', target: div }, { set: 'coremail', context: 'other' })), null);
  assert.equal(action(createShortcutMatcher().match({ key: 'n', target: div }, { set: 'coremail', context: 'calendar' })), 'compose.new');
});

test('arrow keys have a display form and an aria name', () => {
  assert.deepEqual(displayKeys('arrowdown'), [['↓']]);
  assert.equal(ariaKeyShortcuts('coremail', 'tasks.prev'), 'ArrowUp');
});

test('notes page (10.20): N and Alt+N add a note (Alt+N also while typing), the mail keys stay elsewhere', () => {
  for (const set of ['coremail', 'gmail'] as const) {
    const o = { set, context: 'notes' as const };
    assert.equal(action(createShortcutMatcher().match({ key: 'n', target: div }, o)), 'notes.add', `${set}: N`);
    assert.equal(createShortcutMatcher().match({ key: 'n', target: input }, o), null, 'typing is not a shortcut');
  }
  const o = { set: 'coremail' as const, context: 'notes' as const };
  assert.equal(action(createShortcutMatcher().match({ key: 'n', altKey: true, target: input }, o)), 'notes.add', 'Alt+N in the editor');
  assert.equal(action(createShortcutMatcher().match({ key: 'n', altKey: true, target: input }, { ...o, context: 'mail' })), 'compose.new');
});
