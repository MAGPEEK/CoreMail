import { createLucideIcon } from 'lucide-react';

/** Folder with a "no entry" sign: the junk folder, as desktop mail clients show it (the icon set has none). */
export const JunkFolderIcon = createLucideIcon('JunkFolder', [
  ['path', { d: 'M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v1.5', key: 'folder' }],
  ['circle', { cx: '17', cy: '17', r: '5', key: 'ring' }],
  ['path', { d: 'm13.5 13.5 7 7', key: 'bar' }],
]);
