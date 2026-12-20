import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import { common, createLowlight } from 'lowlight';

export const lowlight = createLowlight(common);
/** Languages of the select: the grammars of lowlight's `common` set whose name the server accepts as `language-x`. */
export const CODE_LANGUAGES: string[] = lowlight.listLanguages().filter((l) => /^[a-z0-9+#-]{1,20}$/.test(l)).sort();

/** Code block with syntax colours; writes `<pre><code class="language-x">`. */
export const NoteCodeBlock = CodeBlockLowlight.configure({ lowlight, defaultLanguage: null });
