/**
 * 10.22: built-in note templates. Client-side only — nothing is stored on the server. Each
 * template is HTML in the shapes the editor reads and the server keeps (storage note-html.ts).
 */

export type TemplateId = 'meeting' | 'project' | 'checklist' | 'daily';
export const TEMPLATE_IDS: readonly TemplateId[] = ['meeting', 'project', 'checklist', 'daily'];

export interface NoteTemplate { id: TemplateId; title: string; html: string }

interface Words {
  meeting: string; date: string; people: string; agenda: string; notes: string; decisions: string; actions: string;
  project: string; goal: string; scope: string; milestone: string; due: string; owner: string; status: string; risks: string;
  checklist: string; daily: string; plan: string; done: string; remember: string;
}

const DE: Words = {
  meeting: 'Besprechungsnotiz', date: 'Datum', people: 'Teilnehmende', agenda: 'Tagesordnung', notes: 'Notizen', decisions: 'Beschlüsse', actions: 'Aufgaben',
  project: 'Projektplan', goal: 'Ziel', scope: 'Umfang', milestone: 'Meilenstein', due: 'Fällig', owner: 'Verantwortlich', status: 'Status', risks: 'Risiken',
  checklist: 'Checkliste', daily: 'Tagesnotiz', plan: 'Heute geplant', done: 'Erledigt', remember: 'Nicht vergessen',
};
const EN: Words = {
  meeting: 'Meeting notes', date: 'Date', people: 'Attendees', agenda: 'Agenda', notes: 'Notes', decisions: 'Decisions', actions: 'Action items',
  project: 'Project plan', goal: 'Goal', scope: 'Scope', milestone: 'Milestone', due: 'Due', owner: 'Owner', status: 'Status', risks: 'Risks',
  checklist: 'Checklist', daily: 'Daily note', plan: 'Planned today', done: 'Done', remember: 'Do not forget',
};

const p = (text = ''): string => `<p>${text}</p>`;
const h2 = (text: string): string => `<h2>${text}</h2>`;
const todo = (n: number): string => `<ul data-type="taskList">${'<li data-type="taskItem" data-checked="false"><p></p></li>'.repeat(n)}</ul>`;
const bullets = (n: number): string => `<ul>${'<li><p></p></li>'.repeat(n)}</ul>`;
const row = (cells: string[], head = false): string => `<tr>${cells.map((c) => `<${head ? 'th' : 'td'}><p>${c}</p></${head ? 'th' : 'td'}>`).join('')}</tr>`;

/** The templates in the language of the interface; `dateText` is the already formatted current date. */
export function noteTemplates(lang: string, dateText: string): NoteTemplate[] {
  const w = lang === 'de' ? DE : EN;
  return [
    {
      id: 'meeting', title: w.meeting,
      html: p(`<strong>${w.date}:</strong> ${dateText}`) + p(`<strong>${w.people}:</strong> `)
        + h2(w.agenda) + bullets(3) + h2(w.notes) + p() + h2(w.decisions) + bullets(2) + h2(w.actions) + todo(3),
    },
    {
      id: 'project', title: w.project,
      html: h2(w.goal) + p() + h2(w.scope) + bullets(3) + h2(`${w.milestone}`)
        + `<table><tbody>${row([w.milestone, w.owner, w.due, w.status], true)}${row(['', '', '', '']).repeat(3)}</tbody></table>`
        + h2(w.risks) + bullets(2),
    },
    { id: 'checklist', title: w.checklist, html: todo(5) },
    {
      id: 'daily', title: `${w.daily} ${dateText}`,
      html: h2(w.plan) + todo(3) + h2(w.notes) + p() + h2(w.remember) + bullets(1),
    },
  ];
}
