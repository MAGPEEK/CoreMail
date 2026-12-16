# Plan: Konversationsansicht wie Outlook / Gmail

Stand: 2026-12-16, Basis 10.10.14. Version: nächste freie 10.10.x (Wahl des Leads).

## Ziel

Mails, die zusammengehören, erscheinen in der Mailliste als **eine Zeile**. Die Zeile
lässt sich aufklappen und zeigt alle Mails dieses Verlaufs, auch die eigenen
Antworten aus „Gesendete Elemente“. Im Lesebereich stehen die Mails des Verlaufs
untereinander; die neueste ist offen, ältere sind eingeklappt.

## Was es heute gibt

- Schalter „Nach Konversation gruppieren“ (Einstellungen → Ansicht, Menü der Liste)
  und „Innerhalb einer Konversation: neueste/älteste zuerst“.
- Er sortiert nur: Mails mit gleichem Betreff (ohne „AW:/Re:/WG:“) stehen
  hintereinander, jede als eigene Zeile, nur im aktuellen Ordner und nur in der
  geladenen Seite (`web-client/src/lib/conversationOrder.ts`).
- Fehler davon: Zwei fremde Mails mit Betreff „Rechnung“ landen zusammen;
  Antworten mit geändertem Betreff fallen heraus; eigene Antworten fehlen.
- Der Server kennt bereits echte Verläufe: `Message.threadId` mit Index, abgeleitet aus
  `Message-ID` / `In-Reply-To` / `References` (RFC 5322), aber nur lazy für JMAP
  (`jmap-server/src/mail/thread.ts`, `resolveThreadId`, `deriveMissingThreads`).
  SMTP, IMAP APPEND, ActiveSync und Webmail-Versand lassen es leer.

## Wann gehören Mails zusammen

1. **Kopfzeilen (wie Gmail/Outlook):** Antwortet eine Mail per `In-Reply-To` /
   `References` auf eine bekannte Mail desselben Postfachs, erbt sie deren Verlauf.
   Das ist der Normalfall und erkennt auch Antworten mit geändertem Betreff.
2. **Ersatzregel, wenn Kopfzeilen fehlen** (manche Clients, weitergeleitete Ketten):
   gleicher Betreff ohne Präfixe **und** dieselben Gesprächspartner (Absender und
   Empfänger überschneiden sich, ohne die eigene Adresse) **und** höchstens 30 Tage
   Abstand zur letzten Mail des Verlaufs. So landen zwei „Rechnung“-Mails von
   verschiedenen Absendern nicht zusammen. Das entspricht dem Wunsch „gleicher
   Absender und Empfänger“.
3. Nie zusammen: Mails aus „Junk-E-Mail“; Systemmeldungen (Unzustellbar-Meldungen,
   Lesebestätigungen) bilden keinen Verlauf mit fremden Mails.

Ein Verlauf gilt pro Postfach (freigegebene Postfächer haben ihre eigenen).

## Umsetzung

### 1. Server: Verlauf beim Speichern setzen (Careful)

- `resolveThreadId` aus jmap-server nach `packages/storage` verschieben
  (eine Stelle für alle), um die Ersatzregel aus Abschnitt 2 ergänzen.
- Aufrufen in `storeInboundMessage` / `store-raw.ts` (der Parameter `thread` gibt es
  schon), beim Speichern gesendeter Mails, bei IMAP APPEND und ActiveSync.
- Bestand: einmaliger Hintergrundjob, der `threadId` für alte Mails in Stapeln von
  1000 nachträgt (`deriveMissingThreads` gibt es schon), mit Fortschritt im Log.
- JMAP nutzt danach dieselben Werte; `threadId` bleibt unveränderlich (RFC 8621).
- Index `(folderId, threadId)` für die Liste.

### 2. API (Medium)

- `GET /mail/folders/:folderId/messages?view=conversations`: eine Zeile pro Verlauf
  mit neuester Mail im Ordner, Anzahl Mails, Anzahl ungelesen, Teilnehmer, Anhang,
  Markierung. Seitenweise wie heute, sortiert nach neuester Mail.
- `GET /mail/threads/:threadId`: alle Mails des Verlaufs über Ordner hinweg
  (ohne Papierkorb und Junk), mit Ordnername, sortiert nach Datum.
- Gleiche Rechteprüfung wie bei Einzelmails, auch für freigegebene und
  stellvertretende Postfächer (`foreign-mailbox.ts`).
- Massenaktionen auf einen Verlauf: gelesen/ungelesen, markieren, verschieben,
  löschen. Ein Aufruf mit `threadId` statt einer Liste von IDs.

### 3. Web-Client (Medium, Design vom Lead)

Mailliste, Verlauf zugeklappt:

```
▸ (3)  Alice, Ich, Bob          Re: Angebot Dachsanierung        12:40  📎
```

aufgeklappt:

```
▾ (3)  Alice, Ich, Bob          Re: Angebot Dachsanierung        12:40  📎
       Bob        Passt so, bitte Auftrag schicken           12:40
       Ich        AW: Angebot … (Gesendete Elemente)        11:02
       Alice      Angebot Dachsanierung                     Mo 09:15
```

- Pfeil und Anzahl links, fett, solange eine Mail ungelesen ist. Teilnehmer
  gekürzt, die eigene Adresse als „Ich“.
- Klick auf die Zeile öffnet den Verlauf im Lesebereich; Klick auf den Pfeil klappt auf.
  Tastatur: Pfeil rechts/links klappt auf/zu.
- Unterzeilen eingerückt, kleinere Schrift; Mails aus anderen Ordnern mit
  Ordnername in Grau.
- Lesebereich: Mails des Verlaufs untereinander, neueste (bzw. älteste, je nach
  „Innerhalb einer Konversation“) offen, die anderen als einzeilige Kopfzeile
  mit Absender, Anfang des Textes und Datum; Klick klappt auf. Zitate aus
  älteren Mails werden in diesen Karten eingeklappt angezeigt.
- Antworten / Weiterleiten im Lesebereich bezieht sich auf die jeweils offene Mail.
- Der bestehende Schalter „Nach Konversation gruppieren“ schaltet die neue
  Ansicht ein; Standard bleibt **aus**, für bestehende Nutzer ändert sich nichts.
- Suche bleibt flach (eine Zeile pro Treffer), wie heute.
- Texte in de/en/es/it.

### 4. Nicht Teil dieses Plans

- IMAP `THREAD`-Erweiterung (RFC 5256) und ActiveSync-Konversationen.
- Verläufe zusammenführen oder trennen per Hand.
- Ein eigener Ordner-übergreifender „Alle Mails“-Ordner.

## Tests

- storage: Zuordnung per `In-Reply-To`, per `References` (Eltern fehlt, Großeltern
  bekannt), Ersatzregel (gleicher Betreff + gleiche Partner → zusammen; gleicher
  Betreff + andere Partner → getrennt; > 30 Tage → getrennt), Junk und
  Systemmeldungen getrennt, Nachtrag-Job für Bestand.
- api-gateway: Listenansicht (Anzahl, ungelesen, Seiten), Verlauf über Ordner,
  Rechte bei fremdem/freigegebenem Postfach (kein Zugriff auf fremde Verläufe),
  Massenaktion auf Verlauf.
- web-client: Gruppierung, Auf-/Zuklappen, Tastatur.
- e2e: Alice schreibt Bob, Bob antwortet, Alice antwortet → bei beiden eine Zeile
  mit 3 Mails inklusive der eigenen gesendeten.
- Browser-Check vom Lead: Liste, Aufklappen, Lesebereich, hell/dunkel.

## Reihenfolge

1 (Server) → 2 (API) → 3 (Web-Client), danach Tests, e2e, unabhängige Prüfung,
Browser-Check, Veröffentlichung, Rollout.

## Offene Entscheidung

Aktionen auf einer zugeklappten Zeile (löschen, verschieben, gelesen) wirken auf den
**ganzen Verlauf im aktuellen Ordner**, wie bei Outlook. Die eigene gesendete Mail
bleibt dabei in „Gesendete Elemente“.

## API-Vertrag (fest, Server und Web-Client bauen parallel dagegen)

Alle Pfade unter `/api/v1/mail` (eigenes Postfach) und gleich unter der Basis für
freigegebene/stellvertretende Postfächer (`foreign-mailbox.ts`, Client: `mailApiBase(mailbox)`).

1. `MessageSummary` bekommt `threadId: string` (Server liefert für Mails ohne Verlauf die eigene `id`).
2. `GET /folders/:folderId/messages?view=conversations&limit&offset&sort&dir`
   → `{ conversations: ConversationSummary[], total, limit, offset }`, `total` = Anzahl Verläufe im Ordner.
   ```ts
   interface ConversationSummary {
     threadId: string;
     latest: MessageSummary;   // neueste Mail dieses Verlaufs IN diesem Ordner
     count: number;            // Mails des Verlaufs in diesem Ordner
     totalCount: number;       // Mails des Verlaufs in allen Ordnern außer Papierkorb/Junk
     unread: number;           // ungelesene in diesem Ordner
     participants: string[];   // Absender aller Mails des Verlaufs (alle Ordner außer Papierkorb/Junk), Reihenfolge des ersten Auftretens, Adresse in Kleinbuchstaben, ohne Duplikate
     hasAttachments: boolean;  // irgendeine Mail in diesem Ordner
     flagged: boolean;         // irgendeine Mail in diesem Ordner
   }
   ```
   Sortierung nach `latest` (gleiche `sort`/`dir`-Parameter wie die flache Liste). Snooze-Filter wie heute.
3. `GET /threads/:threadId` → `{ messages: ThreadMessage[] }`, `ThreadMessage = MessageSummary & { folderId: string; folderName: string; folderRole: string | null }`,
   alle Ordner außer Papierkorb/Junk, nicht gelöscht, Datum aufsteigend. 404, wenn kein Treffer im Postfach.
4. `POST /threads/:threadId/actions` Body `{ folderId: string; action: 'read'|'unread'|'flag'|'unflag'|'move'|'delete'; targetFolderId?: string }`
   → `{ affected: number }`. Wirkt nur auf Mails des Verlaufs in `folderId`. `delete` = wie Einzel-Löschen heute (in den Papierkorb bzw. endgültig im Papierkorb).
   Rechte: wie die Einzel-Aktionen (bei fremden Postfächern dieselben Ordnerrechte).
