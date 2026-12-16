# Plan: Antwort- und Weiterleitungsoptionen wie Outlook (10.10.12)

## Ziel

Jeder Nutzer legt fest, wie die ursprüngliche Nachricht beim **Antworten** und beim **Weiterleiten**
eingefügt wird. Die Auswahl entspricht Outlooks „Antworten und Weiterleitungen“.

## Was es schon gibt (bleibt unverändert)

- **TOFU (Top-Posting):** Der Cursor steht oben, darunter folgen die Signatur, eine Trennlinie,
  der Kopfblock (Von / Gesendet / An / Cc / Betreff) und der Originaltext
  (`web-client/src/lib/composeQuote.ts`, `buildQuoteHtml`). Das ist Outlooks Standard
  „Ursprünglichen Nachrichtentext einschließen“.
- **Konversationsansicht:** Sie gibt es schon, mit Gruppierung nach Konversation und der Reihenfolge
  innerhalb einer Konversation (Einstellungen → Ansicht). Hier ist nichts zu tun.
- **Ein langes Zitat wird beim Antworten eingeklappt;** die Signatur steht über dem Zitat; die
  Anhang-Erinnerung ignoriert das Zitat.

## Neue Einstellungen

Einstellungen → Verfassen, zwei Auswahlfelder. Sie werden pro Nutzer serverseitig in den
Präferenzen (`compose`) gespeichert.

| Wert | Beim Antworten | Beim Weiterleiten | Ergebnis |
|---|---|---|---|
| `include` (Standard) | ✓ | ✓ | wie heute: Original unter der Antwort |
| `indent` | ✓ | ✓ | Original eingerückt (`margin-left`) |
| `prefix` | ✓ | ✓ | Original mit senkrechter Zitierlinie links; im Nur-Text-Format „> “ vor jeder Zeile |
| `attach` | ✓ | ✓ | kein Zitat im Text; das Original hängt als `.eml` an (`message/rfc822`) |
| `none` | ✓ | – | kein Zitat; Antwort-Header (`In-Reply-To`, `References`) bleiben, die Konversation hält zusammen |

Der Standard `include` lässt das heutige Verhalten unverändert. Weiterleiten ohne Original gibt es
wie in Outlook nicht.

## Umsetzung

1. **Präferenzen**
   - In `api-gateway/src/lib/user-preferences.ts` kommen `compose.replyQuote` (Enum mit 5 Werten) und
     `compose.forwardQuote` (Enum mit 4 Werten) dazu, beide mit dem Standard `include`.
   - Dazu der Spiegel in `web-client/src/lib/preferences.ts`.
   - Gespeicherte Präferenzen ohne die neuen Felder bekommen beim Lesen den Standard. Es gibt keine
     Migration.
2. **Zitat bauen** (`composeQuote.ts`)
   - `buildQuoteHtml` bekommt den Stil `include | indent | prefix`.
   - Der Stil steht als Wert in `data-cm-quote` und zusätzlich als **Inline-Style**, damit Empfänger
     ohne unser CSS (Outlook, Gmail) dasselbe sehen:
     - `indent`: `margin:0 0 0 2em`
     - `prefix`: `margin:0;padding-left:1em;border-left:2px solid #b5c4df`
   - Für das Nur-Text-Format eine reine Funktion, die jeder Zeile „> “ voranstellt.
3. **Editor** (`editorExtensions.ts`, `useComposeEditor.ts`)
   - Das Blockquote-Attribut liest den Wert von `data-cm-quote` und schreibt ihn samt Inline-Style
     wieder heraus. Gesendete Mails und Entwürfe behalten so den Stil.
   - Das Editor-CSS zeigt Einzug bzw. Linie. Heute blendet es Rand und Einzug für `data-cm-quote` aus.
4. **Verfassen** (`ComposePane.tsx`, `useComposeOriginal.ts`)
   - Der Modus wählt die passende Präferenz: Antworten → `replyQuote`, Weiterleiten → `forwardQuote`.
   - `none` / `attach`: kein Zitat im Text.
   - `attach`:
     - Das Original wird über den vorhandenen Endpunkt `GET /mail/messages/:id/raw` geholt und als
       `File` (`<Betreff>.eml`, `message/rfc822`) angehängt. Das läuft über denselben Weg wie die
       Anhänge beim Weiterleiten heute (`useForwardAttachments`). Der Dateiname wird bereinigt.
     - Beim Weiterleiten mit `attach` werden die einzelnen Anhänge des Originals **nicht** zusätzlich
       angehängt; sie stecken schon in der `.eml`.
     - Ein Fehler beim Holen erscheint als Toast, das Verfassen bleibt möglich.
   - Ein wieder geöffneter Entwurf behält, was beim ersten Öffnen eingefügt wurde (das ist heute schon
     so, weil der Inhalt gespeichert wird).
5. **Einstellungsseite:** zwei `SelectField`s in den Verfassen-Einstellungen, mit Texten in allen
   vier Sprachen (de, en, es, it).
6. **Nur-Text-Antworten:** Bei `prefix` werden die Zeilen mit „> “ zitiert; bei `include` / `indent`
   bleibt es wie heute.

## Tests

- `composeQuote.test.ts`: jeder Stil (Attribut, Inline-Style, Kopfblock bleibt), „> “-Präfix
  für Nur-Text, Leerzeilen.
- Ein Editor-Roundtrip: `data-cm-quote="prefix"` überlebt `setContent` → `getHTML` samt Style.
- Präferenzen: Schema-Test (gültige und ungültige Werte, Standard bei fehlendem Feld).
- Ein Test für den Modus `attach`: Dateiname bereinigt, Typ `message/rfc822`, beim Weiterleiten
  keine Einzelanhänge.
- e2e: Der bestehende Antwort- und Weiterleitungslauf muss mit dem Standard unverändert grün bleiben.

## Bewusst nicht enthalten

- Kein Umschalten pro Mail im Verfassen-Fenster (Outlook hat das auch nicht).
- Kein „> “-Präfix im HTML-Format (Outlook zeigt dort ebenfalls eine Linie).
- Keine Änderung an IMAP-, ActiveSync- oder MAPI-Clients: Sie zitieren selbst.

## Risiko

- Gering. Der Standard verhält sich wie heute, und alles läuft im Browser über vorhandene Endpunkte.
- Zu prüfen ist, wie Outlook und Gmail die Inline-Styles von `indent` und `prefix` darstellen. Das
  sind gängige Muster, Gmail nutzt dieselbe Linie.
