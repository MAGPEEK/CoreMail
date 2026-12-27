# Versionshistorie

> 🇬🇧 [English version](version-history.md)

Die Höhepunkte jeder CoreMail-Version, neueste zuerst. Jede Änderung steht im [Changelog](../CHANGELOG.md); die Release-Notes liegen in [releases/](releases/).

## Letzte Versionen

- **v10.26.0** — Backup & Restore neu aufgebaut: Aufbewahrung nach Tag, Woche, Monat und Jahr, Anheften, geführte Wiederherstellung einzelner Nachrichten, Kontakte, Notizen und Aufgaben, inkrementelle Sicherung mit dedupliziertem Speicher, monatliche ZIP-Kopie, Übernahme alter ZIP-Sicherungen ([Release Notes](releases/v10.26.0.md)).
- **v10.25.1** — Admin-Panel: lesbare kleine Schrift, die Anzeigegröße folgt der Textgröße des Browsers, Druck-Zustand an Schaltflächen und Links, Korrekturen am Menü „Anzeige“ der Übersicht ([Release Notes](releases/v10.25.1.md)).
- **v10.25.0** — Admin-Panel: Passwort-Generator in den Postfach-Dialogen, kompakte Karte „Angriffs-Erkennung“, Menüpunkt „MCP“ ([Release Notes](releases/v10.25.0.md)).
- **v10.24.15** — IMAP listet die Hilfsordner nicht mehr auf, die ein MAPI-Desktop-Client für seinen Abgleich anlegt ([Release Notes](releases/v10.24.15.md)).
- **v10.24.14** — MAPI-Cachemodus: Ein doppelt hochgeladener Eintrag wird nicht mehr zurückgeschickt ([Release Notes](releases/v10.24.14.md)).
- **v10.24.13** — IMAP-Punktmodus: Die Ordnerliste nennt auch die Ebenen über geteilten Ordnern ([Release Notes](releases/v10.24.13.md)).
- **v10.24.12** — Zertifikate für weitere Domains werden nicht mehr ungefragt Standard; die laufende Ausstellung hat einen eigenen Kasten ([Release Notes](releases/v10.24.12.md)).
- **v10.24.11** — Beim Speichern von Terminen bleiben Organisator, Gast-Antworten und die Wiederholung älterer Termine erhalten ([Release Notes](releases/v10.24.11.md)).
- **v10.24.10** — Termine und Kontaktgruppen werden an einer Stelle gespeichert; strengerer Schutz privater Termine in geteilten Kalendern ([Release Notes](releases/v10.24.10.md)).
- **v10.24.9** — JMAP-Principals zeigen nur noch die eigene Domain ([Release Notes](releases/v10.24.9.md)).
- **v10.24.8** — Audit-Fixes: eindeutige Archivnamen im Voll-Backup, vollständige Archivliste, CalDAV/CardDAV-Schreibkonflikte mit 412, SMTP-Limits für private Adressen, Grenze für JMAP Email/get, Admin-Schutz für geteilte Aufgabenlisten und Notizbücher ([Release Notes](releases/v10.24.8.md)).
- **v10.24.7** — IMAP COPY/MOVE lesen die Markierungen im Datenbank-Vorgang, eine gleichzeitige Änderung bleibt erhalten ([Release Notes](releases/v10.24.7.md)).
- **v10.24.6** — Aus der Quarantäne freigegebene Kalenderantworten ändern den Termin wieder; IMAP COPY/MOVE beachten die Rechte für Markierungen ([Release Notes](releases/v10.24.6.md)).
- **v10.24.5** — Audit-Fixes: Transportregeln beschädigen keine Mails, Kalenderantworten erst nach den Regeln, Speichergrenze im SMTP, Weiterleitungsschleifen, Sendelimit, Aufgaben im Backup, Rechte bei IMAP APPEND ([Release Notes](releases/v10.24.5.md)).
- **v10.24.4** — Audit-Fixes: Speichergrenzen in JMAP/CalDAV, erneute Anmeldung und Domain-Grenze für Admins, Markierungen in geteilten Postfächern, Lesebestätigung nur einmal ([Release Notes](releases/v10.24.4.md)).
- **v10.24.3** — IMAP-Punkt-Modus: geteilte Ordner mit klein geschriebenem Standardnamen lassen sich wieder öffnen; Warnung zu ausgeblendeten Ordnern nur einmal ([Release Notes](releases/v10.24.3.md)).
- **v10.24.2** — IMAP-Punkt-Modus: Standardordner geteilter Postfächer unter ihren Webmail-Namen, in Outlook sichtbar ([Release Notes](releases/v10.24.2.md)).
- **v10.24.1** — Synchronisierungs-Hilfsordner in der Webmail immer ausgeblendet; IMAP-Debug-Log nennt die Ordner ([Release Notes](releases/v10.24.1.md)).
- **v10.24.0** — Geteilte Postfächer in Outlook über IMAP: wahlweise "." als Trennzeichen für geteilte und delegierte Postfächer ([Release Notes](releases/v10.24.0.md)).
- **v10.23.3** — Fixes aus dem Audit: keine Bounce-Schleife durch Weiterleitungsregeln, Passkeys werden beim Passwortwechsel entfernt, sicherere Aufbewahrung, Abbruch geplanter Sendungen, private Aufgaben in geteilten Listen verborgen ([Release Notes](releases/v10.23.3.md)).
- **v10.23.2** — DKIM-Eintrag im Standard-Schlüsselformat ([Release Notes](releases/v10.23.2.md)).
- **v10.23.1** — Eine abgelehnte Mail wird nicht mehr als geplant angezeigt ([Release Notes](releases/v10.23.1.md)).
- **v10.23.0** — Aufgabenlisten und Notizbücher teilen, Aufgaben zuweisen und kommentieren; Synchronisierungsordner ausgeblendet solange leer; eingefügte Bilder als eingebettete Anhänge; Zahlenfelder repariert ([Release Notes](releases/v10.23.0.md)).
- **v10.22.0** — Notizen-Editor: Fokus-Modus, Inhaltsverzeichnis, Hinweisboxen, Aufklappbereiche, Code-Blöcke, Notiz-Links, Vorlagen; Adress-Vorschläge aus gesendeten Mails ([Release Notes](releases/v10.22.0.md)).
- **v10.21.0** — Aufgaben neu gestaltet: Listenkopf, Tabellenansicht, „Mein Tag“, Dateien an Aufgaben, eingeklapptes „Erledigt“, Aufgaben aus dem Kalender öffnen ([Release Notes](releases/v10.21.0.md)).
- **v10.20.0** — Notizen mit Notizbüchern, Editor mit Formatierung, Checklisten, Anheften, Papierkorb und Sicherung ([Release Notes](releases/v10.20.0.md)).
- **v10.19.0** — Aufgabenlisten mit Schritten, intelligenten Listen und Schnelleingabe, Erinnerungen vom Server, Listen über CalDAV und ActiveSync ([Release Notes](releases/v10.19.0.md)).
- **v10.18.0** — Größere Schrift im Webmail, Kalenderfarben, Formatierungsleiste oben, Tastenkürzel für neue Mail, Fixes für Ordner-Löschen und MAPI-Sync ([Release Notes](releases/v10.18.0.md)).
- **v10.17.1** — MAPI: Desktop-Clients können selbst angelegte Kalender löschen ([Release Notes](releases/v10.17.1.md)).
- **v10.17.0** — Kalender: Kontextmenü per Rechtsklick zum Öffnen und Löschen von Terminen und Serien ([Release Notes](releases/v10.17.0.md)).
- **v10.16.5** — Oberfläche überarbeitet: Ziehen mit Touch und Stift, Systemeinstellungen für Transparenz und Kontrast, ruhigere Bewegung, einheitliche Anmeldeseiten und Texte ([Release Notes](releases/v10.16.5.md)).
- **v10.16.4** — Desktop-Clients im Cache-Modus sehen Änderungen aus Webmail, IMAP und ActiveSync (Ordner, verschobene Mails, Termine) ohne Neustart ([Release Notes](releases/v10.16.4.md)).
- **v10.16.3** — Desktop-Clients im Cache-Modus können über MAPI wieder senden (RopTransportSend) ([Release Notes](releases/v10.16.3.md)).
- **v10.16.2** — Desktop-Clients im Cache-Modus erhalten Termine und Kontakte aus Webmail, CalDAV/CardDAV und ActiveSync ([Release Notes](releases/v10.16.2.md)).
- **v10.16.1** — Desktop-Kalender über MAPI zeigt Termine auch nach einem Neustart des Servers (Eigenschafts-IDs werden pro Postfach gespeichert) ([Release Notes](releases/v10.16.1.md)).
- **v10.16.0** — Kontakte über MAPI (Desktop-Mailprogramme, online und im Cache-Modus: anzeigen, anlegen, ändern, löschen) und Senden aus dem Desktop-Mailprogramm repariert ([Release Notes](releases/v10.16.0.md)).
- **v10.15.1** — Korrekturen aus dem Code-Audit: keine DKIM-signierte Weiterleitung von Junk durch Transportregeln, Container-Rechte gehärtet, Löschrecht für \Deleted, Systemordner über IMAP geschützt, gleichzeitige Schreibvorgänge (Termin-Antworten, JMAP, Kontingent) korrigiert ([Release Notes](releases/v10.15.1.md)).
- **v10.15.0** — Webmail: Einstellung „Durchsichtigkeit der Bereiche“ mit Glas-Effekt; Desktop-Kalender über MAPI: Nachrichtenstatus, Tiefe und eigene Zeitzonen-Definition des Clients ([Release Notes](releases/v10.15.0.md)).
- **v10.14.1** — Desktop-Clients über MAPI: ein neu gespeicherter Termin hat seine Kennungen sofort nach dem Speichern (wahrscheinliche Ursache der verbliebenen Meldung „Kalender konnte nicht gelesen werden“); Debug-Log nennt fehlende Eigenschaften ([Release Notes](releases/v10.14.1.md)).
- **v10.14.0** — Desktop-Clients über MAPI speichern Termine ohne die Meldung „Kalender konnte nicht gelesen werden“ (Ordner Freebusy Data); SSO gehärtet (eine Organisation, https, Adressprüfung) und Fehler behoben; Korrekturen bei MFA- und Passkey-Anmeldung (abgelaufener Schritt, Bestätigung, Authenticator-Einrichtung in der BCP); Branding-Seite in drei Bereichen; Länder zu IP-Adressen im Angriffsschutz ([Release Notes](releases/v10.14.0.md)).
- **v10.13.0** — Log-Weiterleitung an ein SIEM (Syslog/Webhook, ECS); Verfolgungs-ID und Schema 2 für den Mailfluss, protokollierte SMTP-Ablehnungen; einstellbare Aufbewahrung der Protokolle; Nachweise zur Aufbewahrung (Audit je Paket, Vorschau, Alarm-Mail, Export-Prüfsummen, S3 Object Lock); LDAP-Bind-Passwort verschlüsselt; Ansichtsgröße pro Admin und breitere Seiten im BCP ([Release-Notes](releases/v10.13.0.md)).
- **v10.12.1** — Entzogene Berechtigungen greifen auf allen Protokollen (MAPI-Nachprüfung, JMAP-Push, IMAP IDLE, Deaktivierung des Inhabers); verschiebbare Kacheln im BCP-Dashboard; maskierte Benutzernamen bei Fehlanmeldungen in Logs; An Entwürfe angehängte Nachrichten aus Desktop-Clients über MAPI werden mitgesendet; engere Grenzen für den Verfügbarkeitsdienst und die REST-Frei/Gebucht-Abfrage; ältere Termine mit unbekannter Klassifizierung gelten als privat ([Release-Notes](releases/v10.12.1.md)).
- **v10.12.0** — Geteilte Kalender, gelöschte Termine und Frei/Gebucht-Zeiten von Kollegen für Desktop-Clients über MAPI; Fehler im BCP quittieren; Frei/Gebucht innerhalb der Domain sichtbar; übersichtlichere Webmail und BCP ([Release-Notes](releases/v10.12.0.md)).
- **v10.11.1** — Antworten und Weiterleiten aus Desktop-Clients über MAPI, schnellerer Ordnerwechsel, RTF-Notizen, Korrekturen im BCP ([Release-Notes](releases/v10.11.1.md)).
- **v10.11.0** — Kalender für Desktop-Clients über MAPI: eigene Kalender, Termine und Serien, Besprechungen, Cached Mode ([Release-Notes](releases/v10.11.0.md)).
- **v10.10.18** — Desktop-Clients über MAPI starten und laden Mails; freigegebene Postfächer erscheinen automatisch; Ordner löschen und Antworten funktionieren ([Release-Notes](releases/v10.10.18.md)).
- **v10.10.17** — Klarere Ablehnung für den Helpdesk bei Konten mit Zugriff auf Postfach oder Kalender eines Admins ([Release-Notes](releases/v10.10.17.md)).
- **v10.10.16** — Kalender-Druck druckt den ganzen Kalender; Sicherheitskorrekturen für SMTP, IMAP, ActiveSync, JMAP, Admin-Rechte und Deployment ([Release-Notes](releases/v10.10.16.md)).
- **v10.10.15** — Konversationsansicht wie in Outlook und Gmail: eine aufklappbare Zeile pro Verlauf, mit eigenen gesendeten Antworten; Verläufe aus den Antwort-Kopfzeilen ([Release-Notes](releases/v10.10.15.md)).
- **v10.10.14** — Hinweistext zur Zitierlinie nennt die Option in allen Sprachen mit vollem Namen ([Release-Notes](releases/v10.10.14.md)).
- **v10.10.13** — Unzustellbar-Meldungen an Alias-Adressen kommen an und werden nur einmal weitergeleitet; englischer Hinweistext ([Release-Notes](releases/v10.10.13.md)).
- **v10.10.12** — Antwort- und Weiterleitungsoptionen wie in Outlook (einschließen, einrücken, Zitierlinie, anfügen, nicht einschließen); POP3-Zeitlimit vor der Anmeldung; weniger Abfragen beim Versand; Gateway-Verbindungsgrenzen werden durchgereicht ([Release-Notes](releases/v10.10.12.md)).
- **v10.10.11** — Fern-Löschen erreicht das Handy sofort; Grenzen für JMAP-Push; IMAP-FETCH-Bereiche zusammengefasst; Anmelde- und Sperr-Fixes für IMAP/POP3; Unzustellbar-Meldungen werden wiederholt; Synology-Redis mit AOF ([Release-Notes](releases/v10.10.11.md)).
- **v10.10.10** — IMAP/POP3 überstehen Verbindungsabbrüche und schließen Verbindungen endgültig; Admin-Reset entfernt die Wiederherstellungsadresse; geplante Mails behalten Anhänge; Grenzen für ActiveSync und JMAP ([Release-Notes](releases/v10.10.10.md)).
- **v10.10.9** — .ics-Dateien importieren (in den Kalender ziehen, Knopf am Mail-Anhang); externe Bilder beim Antworten und Weiterleiten ([Release-Notes](releases/v10.10.9.md)).
- **v10.10.8** — Port 25 blockiert nicht mehr nach einem Verbindungsansturm: abgewiesene Verbindungen werden endgültig geschlossen ([Release-Notes](releases/v10.10.8.md)).
- **v10.10.7** — DKIM-Schlüsselwechsel ohne Ausfall, CalDAV/CardDAV-Delta-Sync, sicherere Wiederherstellung, robusterer Spamfilter, Kalender- und Kontakt-Korrekturen ([Release-Notes](releases/v10.10.7.md)).
- **v10.10.6** — DNS-Blockliste wirkt wieder, Entzug einer MAPI-Freigabe greift sofort, S/MIME meldet keinen Schutz mehr, den es nicht gibt, große Wiederherstellungen behalten Ordner und Markierungen ([Release-Notes](releases/v10.10.6.md)).
- **v10.10.5** — Quarantäne-Einträge älter als 90 Tage werden entfernt, Fehlversuch- und Raten-Zähler können nicht mehr dauerhaft sperren ([Release-Notes](releases/v10.10.5.md)).
- **v10.10.4** — UIDNEXT pro Ordner (IMAP), umbenannte Ordner werden in jedem Client richtig synchronisiert ([Release-Notes](releases/v10.10.4.md)).
- **v10.10.3** — Kein Anhang-Download mehr aus dem Postfach eines deaktivierten Inhabers, keine Unzustellbar-Meldungen an gefälschte Absender, gesperrte Zählung der Ordner-Zähler auf allen Wegen ([Release-Notes](releases/v10.10.3.md)).
- **v10.10.2** — Korrekturen aus der Code-Prüfung: Indizes für die Dateiprüfung beim Löschen, Backup-Aufbewahrung und Export, neue UIDVALIDITY für neu angelegte Postfächer, keine Weiterleitung über Port 25 ([Release-Notes](releases/v10.10.2.md)).
- **v10.10.1** — Neue-Mail-Hinweis mit Briefumschlag statt E-Mail-Emoji (unter Windows wie eine Kamera gezeichnet); Ordner-Symbole in den Einstellungen wie in der Ordnerleiste ([Release-Notes](releases/v10.10.1.md)).
- **v10.10.0** — Mails per Drag & Drop zwischen eigenem Postfach und freigegebenen / delegierten Postfächern verschieben, mit Rechteprüfung auf beiden Seiten, Quota und Audit ([Release-Notes](releases/v10.10.0.md)).
- **v10.9.10** — Ordner-Zähler (ungelesen / gesamt) werden nach jeder Änderung neu gezählt und beim Start repariert; die Webmail zeigt gelesene Mails nicht mehr als ungelesen an ([Release-Notes](releases/v10.9.10.md)).
- **v10.9.9** — Zertifikats-Chips zeigen je Protokoll Standard / per Name / aus; mehrere Mail-Domains mit eigenen Zertifikaten je Protokoll, Client-Einstellungen je Domain und Login-Name, HTTPS-Prüfung je Name ([Release-Notes](releases/v10.9.9.md)).
- **v10.9.8** — Die Zertifikatsseite warnt nicht mehr fälschlich, IMAP/SMTP lieferten ein anderes Zertifikat, wenn diese Protokolle ein eigenes Zertifikat haben (imap./smtp.<Domain>) ([Release-Notes](releases/v10.9.8.md)).
- **v10.9.7** — Kleinere Korrekturen aus dem Review von 10.9.6: kein verlorener Web Push, neu freigegebene Postfächer per WebSocket gemeldet, Datenbankfehler zählen nicht mehr als Fehlanmeldung, aktuelle Postfachgrößen in der Admin-Liste ([Release-Notes](releases/v10.9.7.md)).
- **v10.9.6** — Korrekturen aus den Audits vom 13.12.2026: Fehlversuch-Limits nicht mehr durch parallele Anfragen umgehbar, Passwortwechsel widerruft App-Passwörter, S/MIME behält den Kopf und wird auf Viren geprüft, keine verlorenen Umleitungen durch Transportregeln, JMAP-Ordnerlöschung behält die Mails, Entwürfe überschreiben kein anderes Gerät, deutlich weniger Last für Outlook, IMAP, ActiveSync und Greylisting ([Release-Notes](releases/v10.9.6.md)).
- **v10.9.5** — Mail-Ports wählen das Zertifikat nach dem angefragten Namen (SNI): `imap.`-/`smtp.`-Zertifikate und das `mail.`-Zertifikat funktionieren nebeneinander ([Release-Notes](releases/v10.9.5.md)).
- **v10.9.4** — Korrekturen: ein vertrauenswürdiges `imap.`-Zertifikat auf IMAP gilt nicht mehr als unpassend (und der Korrektur-Knopf verschiebt IMAP nicht mehr zurück), Passwortänderung mit Sperre gegen Durchprobieren, ein Datenbankfehler ersetzt das geladene Zertifikat nicht mehr, Ordner löschen / EXPUNGE / MOVE erfassen keine zwischenzeitlich geänderten Mails, kein SMTP-Stillstand bei langen Zeilen, identische Warnmails gehen nicht mehr verloren ([Release-Notes](releases/v10.9.4.md)).
- **v10.9.3** — Korrekturen aus einem Code-Audit: das Vollbackup enthält geteilte und deaktivierte Postfächer, offene Weiterleitung über `/owa/` geschlossen, EMS-Postfachbefehle prüfen die Postfachregeln, keine doppelten Mails nach Speicher-Aussetzern, keine verlorenen Unzustellbarkeitsberichte, IMAP lädt weniger pro Befehl ([Release-Notes](releases/v10.9.3.md)).
- **v10.9.2** — Korrekturen für Zertifikate pro Protokoll: `imap.`- / `smtp.`- / `pop.`-Namen gelten auf den Mail-Ports als passend, der Korrektur-Knopf verschiebt nur die warnenden Protokolle, HTTPS bleibt grün, wenn ein anderes Zertifikat den öffentlichen Namen per SNI ausliefert ([Release-Notes](releases/v10.9.2.md)).
- **v10.9.1** — Sicherheitskorrekturen aus dem Audit vom 12.12.2026: begrenzte Terminwiederholungen, Grenzen für iTIP, IMAP/JMAP/POP3/DAV/ActiveSync, Anfrage-Inhalte erst nach der Anmeldung; ein `JWT_SECRET` mit `CHANGE-ME` verhindert den Start — **vor dem Update prüfen** ([Release-Notes](releases/v10.9.1.md)).
- **v10.9.0** — Ein Zertifikat pro Protokoll (SMTP, IMAP, POP3, HTTPS) mit grün/grauen Schalter-Badges, Erkennung von Reverse-Proxys vor CoreMail mit konkreten Hinweisen, TLS-Passthrough mit PROXY-Protokoll, Helm `ingress.mode` ([Release-Notes](releases/v10.9.0.md)).
- **v10.8.3** — Externe Clients zeigen `imap.<domain>` / `smtp.<domain>` der Postfach-Domain, wenn diese Namen auf den Server zeigen und das Zertifikat sie abdeckt ([Release-Notes](releases/v10.8.3.md)).
- **v10.8.2** — Korrekturen: Zwei-Faktor-Einrichtung hinter gemeinsamer Client-Adresse, HTTPS liefert das dafür eingeschaltete Zertifikat, keine zweite Let's-Encrypt-Bestellung, HTTPS-Warnung prüft den öffentlichen Endpunkt ([Release-Notes](releases/v10.8.2.md)).
- **v10.8.0** — Wartezeit nach falschen Web-Anmeldungen: ab dem dritten Fehlversuch wartet die Anmeldeseite 5, 10 … 30 Sekunden, gezählt pro Konto und Client-Adresse ([Release-Notes](releases/v10.8.0.md)).
- **v10.7.0** — Webmail in drei Spalten: Symbolleiste links plus Ordner-, Listen- und Inhaltskarte, ohne Kopfleiste und Ribbon, Benachrichtigungen, Petrol als Standardfarbe ([Release-Notes](releases/v10.7.0.md)).
- **v10.6.1** — Korrektur: Let's-Encrypt-Zertifikate lassen sich wieder anfordern (Einrichtungs-Assistent und BCP) ([Release-Notes](releases/v10.6.1.md)).
- **v10.6.0** — Authentifizierung: MFA-Richtlinie mit Ausnahmen pro Benutzer und Frist für Admins, Gerät merken, Passkeys, Passwort-Zurücksetzung mit Wiederherstellungsadresse, Selbstregistrierung, Let's Encrypt im Einrichtungs-Assistenten ([Release-Notes](releases/v10.6.0.md)).
- **v10.5.0** — Angriffsschutz (gesperrte IPs/Konten mit Entsperren, Sperrliste für alle Dienste, Sperre von Wiederholungstätern, Benachrichtigungen), Sendelimit pro Konto, gehärteter Webserver, MFA-Pflicht und eine lokale erste Domain im Einrichtungs-Assistenten ([Release-Notes](releases/v10.5.0.md)).
- **v10.4.2** — Einrichtungs-Assistent in fünf Schritten mit Secrets-Download, Zertifikat per Klick im Dashboard und ein Neustart-Knopf im Admin-Panel ([Release-Notes](releases/v10.4.2.md)).
- **v10.4.1** — Kein Init-Container mehr: Der Hauptcontainer erzeugt Secrets und Konfiguration selbst, die anderen Container warten auf ihre Dateien ([Release-Notes](releases/v10.4.1.md)).
- **v10.4.0** — Einrichtungs-Assistent: Bereitstellung mit drei Befehlen aus einer einzigen Compose-Datei, automatisch erzeugte Secrets, ein geführter Einrichtungs-Assistent (Domain, Admin, Secrets sichern, DNS, Zertifikat) und Compose-Dateien ohne Pflicht-Parameter ([Release-Notes](releases/v10.4.0.md)).
- **v10.3.0** — Eine MCP-Schnittstelle für Admins (ab Werk aus, persönliche Tokens zum Lesen oder Ändern mit den Rechten des Admins), eine neu geordnete Branding-Seite mit nur einem Logo und daraus erzeugtem Favicon, neutrale Wortwahl überall und eine kürzere README ([Release-Notes](releases/v10.3.0.md)).
- **v10.2.0** — Eine neue Webmail-Oberfläche (eine vereinfachte Befehlsleiste, schwebende Bereiche, Hintergrundbilder, Favoriten, Datumsgruppen, E-Mail-Vorlagen), Suchvorschläge aus dem ganzen Postfach, erweiterbare Tabellen in Mails, Kalendertermine nach „Anzeigen als“ dargestellt, korrigierte Aufbewahrungsrichtlinien und Details in der Nachrichtenablaufverfolgung ([Release-Notes](releases/v10.2.0.md))
- **v10.1.0** — Ein ruhigerer Verfassen-Bereich (abgehobene Karte, „Senden“ als einziger farbiger Split-Button oben links, Formatleiste unten)
- **v10.0.0** — **Raum- und Gerätepostfächer sind entfernt**; stattdessen ein freigegebenes Postfach oder ein freigegebener Kalender. Raumdaten werden beim Start nach einer Pflichtsicherung gelöscht — **Breaking, vor dem Upgrade die [Upgrade-Hinweise](releases/v10.0.0.md) lesen**.
- **v9.5.1** — Korrektur einer falschen MAPI-HTTPS-Warnung ([Release-Notes](releases/v9.5.1.md)).
- **v9.5.0** — ActiveSync-Telefone synchronisieren Kalender, Aufgaben, Notizen und Kontakte in beide Richtungen, eine CalDAV-Aufgabenliste für Apple Erinnerungen / Thunderbird / DAVx⁵, Kontakte mit mehreren Adressen und Telefonnummern sowie Kontaktlisten, Ordnerberechtigungen mit Rollen (auch als IMAP-ACL), auf Domains beschränkte Admin-Rollen, der zwischengespeicherte Modus für Desktop-Clients über MAPI, Profilfotos, ein barrierefreies und responsives Webmail sowie DMARC-Ausrichtung nach der Public Suffix List ([Release-Notes](releases/v9.5.0.md)).
- **v9.4.0** — Desktop-Mailprogramme verbinden sich wieder über **MAPI over HTTP** (Opt-in, Online-Modus), Protokollzugriffs-Schalter pro Server, Domain und Postfach, ActiveSync 12.1/14.0/14.1, Echtzeit-Push mit installierbarem Webmail (PWA, Web Push), ein überarbeitetes Webmail (Verfassen im Lesebereich mit Entwurfs-Tabs, Kalender mit Serienausnahmen und Terminplanungs-Assistent, Aufgaben und Nachverfolgungs-Flags), Postfachverwaltung (Auto-Mapping, Gesendet-Kopien, Mailfluss), mitwandernde persönliche Einstellungen, Webmail-Richtlinien, Absenderlisten und Spoofing-Einstellungen sowie TLS 1.0/1.1 für alte Clients als Opt-in ([Release-Notes](releases/v9.4.0.md)).
- **v9.3.0** — Branding (Name, Farben, Logo, Login-Seite), Let's Encrypt funktioniert hinter NAT und Mail-Zertifikate wirken sofort, freigegebene und delegierte Postfächer im Ordnerbereich des Webmails, Wiederherstellung aus gespeicherten Sicherungen plus empfohlene Sicherung ([Release-Notes](releases/v9.3.0.md)).
- **v9.2.0** — Barrierefreier Dark Mode (WCAG 2.2 AA) in Webmail und Admin-Panel, jede BCP-Funktion geprüft und korrigiert, ClamAV-Einstellungen mit EICAR-Selbsttest ([Release-Notes](releases/v9.2.0.md)).
- **v9.1.0** — Freigegebene und delegierte Postfächer in IMAP-Clients (`Shared/`, `Other Users/`), vollständiges RFC-5256-REFERENCES-Threading, gelöschte Elemente in Shared Mailboxes wiederherstellen, Helm-Chart auf echtem Cluster getestet ([Release-Notes](releases/v9.1.0.md)).
- **v9.0.0** — Sicherheitshärtung nach OWASP (gemeinsame Login-Sperre, HttpOnly-Refresh-Cookies, DMARC-Durchsetzung, ReDoS-/DoS-Grenzen, verschlüsselte Backups, Schema-Sync ohne stillen Datenverlust); erweiterte Mail-Logik (DSN, CHUNKING, SMTPUTF8, QRESYNC, SORT/THREAD, Quota-Stufen, gelöschte Elemente wiederherstellen, Server-Entwürfe mit Rückgängig-Senden); automatische Einrichtung für Thunderbird/Apple; Docker-Compose-Varianten minimal/standard/full; Helm-Chart 2.0.0; Ende-zu-Ende in beiden Speichermodi getestet ([docs/e2e.md](e2e.md)). **Breaking — vor dem Upgrade die [Upgrade-Hinweise](releases/v9.0.0.md) lesen**

## Hinweise

**Hinweis zu Desktop-Clients** (seit v9.4.0): Desktop-Mailprogramme können sich über **MAPI over HTTP** verbinden — Opt-in (Protokollschalter `mapi`, **standardmäßig aus**), Online- und **zwischengespeicherter Modus** (zwischengespeichert seit v9.5.0), Basic-Authentifizierung über HTTPS (kein NTLM; bei aktivem MFA ein App-Passwort), Anleitung in [docs/mapi.md](mapi.md). EWS bleibt entfernt. Alternativ wird der Client als **IMAP**-Konto eingerichtet, Kalender + Kontakte via CalDAV/CardDAV (ein CalDAV-Synchronizer-Plugin; oder Apple Kalender, Thunderbird Lightning).

**Hinweis (seit v5.6.0)**: Der OAuth2-Authorization-Server unter `/oauth2/*` wurde komplett entfernt — XOAUTH2 hat in der Praxis keine Mainstream-Client-UI-Unterstützung für Server anderer Anbieter. JWT läuft jetzt wieder mit HS256 (`JWT_SECRET`). REST-API + MWA/BCP nutzen Session-JWTs über `/auth/login`, Mail-Clients App-Passwörter.

**Hinweis (seit v5.6.1)**: Verteilergruppen wurden entfernt — moderne Teams nutzen Shared Mailboxes (mit Aliasen) für Team-Postfächer oder externe Listserv-Tools (Mailman, listmonk) für reine Outbound-Verteiler.

## Höhepunkte je Versionslinie

### v10.x

| Version | Highlights |
|---------|-----------|
| **v10.8.3** | **Servernamen je Mail-Domain.** Webmail → Einstellungen → Externe Clients und das Apple-Profil zeigen `imap.<domain>` / `smtp.<domain>` der Postfach-Domain, wenn der A-Record auf diesen Server zeigt und das IMAP- bzw. SMTP-Zertifikat den Namen abdeckt; sonst bleibt der eingestellte Name. Folgt DNS-Änderungen innerhalb von 5 Minuten. |
| **v10.8.2** | **Korrekturen.** Die Zwei-Faktor-Einrichtung scheitert nicht mehr mit „zu viele Versuche“, wenn viele Benutzer eine Client-Adresse teilen; eine ersetzte Einrichtung und ein falscher Code werden erklärt. Bei mehreren Zertifikaten für einen Hostnamen liefert HTTPS das für HTTPS eingeschaltete; das Dashboard bietet Let's Encrypt nicht erneut an, eine zweite Bestellung für abgedeckte Namen wird abgelehnt. Die HTTPS-Warnung prüft, was Clients am öffentlichen Hostnamen erhalten, unabhängig davon, wer TLS beendet. (10.8.1 wurde nicht veröffentlicht.) |
| **v10.8.0** | **Wartezeit nach falschen Web-Anmeldungen.** Ab dem dritten Fehlversuch eines Kontos von einer Client-Adresse muss der nächste Versuch 5, 10, 15 … bis 30 Sekunden warten (Webmail und Admin-Panel, Passwort- und MFA-Schritt); Countdown auf den Anmeldeseiten; drei neue Einstellungen `MAIL_AUTH_DELAY_*`. Konto- und IP-Sperren unverändert. |
| **v10.7.0** | **Webmail in drei Spalten.** Symbolleiste mit Benachrichtigungen, Einstellungen und Profil; Ordner-, Listen- und Inhaltskarte; Auswahlleiste, Werkzeugleisten in Kalender und Kontakten, Benachrichtigungen, Standardfarbe Petrol — [Release-Notes](releases/v10.7.0.md) |
| **v10.6.1** | **Korrektur.** Let's-Encrypt-Zertifikate lassen sich mit geladenen Passkeys wieder anfordern (eine Kopie der ASN.1-Bibliotheken) — [Release-Notes](releases/v10.6.1.md) |
| **v10.6.0** | **Authentifizierung.** BCP-Gruppe Authentifizierung, MFA-Richtlinie (alle / Admins / pro Benutzer, Admin-Frist ≤ 14 Tage), Gerät merken, Passkeys (ohne Passwort, standardmäßig aus), Passwort-Zurücksetzung mit Wiederherstellungsadresse und zweitem Faktor, Selbstregistrierung mit Freigabe und Einladungscodes, Zertifikatsschritt im Assistenten, Korrekturen am Angriffsschutz — [Release-Notes](releases/v10.6.0.md) |
| **v10.5.0** | **Angriffsschutz.** Gesperrte IPs/Konten mit Entsperren, Sperr- und Ausnahmeliste für alle Dienste, stufenweise automatische Sperre, Admin-Benachrichtigungen, alle Protokolle im Angriffs-Dashboard, Sendelimit pro Konto, HTTP-Zeitlimits und Verbindungsgrenzen, MFA-Pflicht, Assistent startet mit example.local — [Release-Notes](releases/v10.5.0.md) |
| **v10.4.2** | **Schlankerer Assistent und Neustart-Knopf.** Secrets-Download statt Befehlen, DNS- und Zertifikatsschritt ins Admin-Panel verlegt, Let's-Encrypt-Karte im Dashboard, "CoreMail neu starten" unter Server & Health — [Release-Notes](releases/v10.4.2.md) |
| **v10.4.1** | **Kein Init-Container mehr.** Der coremail-Container erzeugt ./secrets und die mitgelieferte Konfiguration beim ersten Start; PostgreSQL, Redis und optionale Dienste warten auf ihre Dateien. Update mit --remove-orphans — [Release-Notes](releases/v10.4.1.md) |
| **v10.4.0** | **Einrichtungs-Assistent.** Drei Befehle zum Bereitstellen (eine Compose-Datei laden, `docker compose up -d`), Secrets automatisch in `./secrets`, Setup-Token in einer Datei, geführter Assistent mit DNS-Prüfung und Zertifikat, alle Compose-Varianten ohne `.env`, Helm-Chart erzeugt fehlende Secrets — [Release-Notes](releases/v10.4.0.md) |
| **v10.3.0** | **MCP-Schnittstelle für Admins und Branding-Seite.** `/mcp` für MCP-Clients (Schalter unter Infrastruktur, ab Werk aus; persönliche Tokens zum Lesen oder Ändern, dieselbe Rolle und Domain-Beschränkung wie im Admin-Panel, jeder Aufruf im Audit-Log), Branding-Seite mit nur einem Logo, daraus erzeugtem Favicon und einer Speicherleiste, Karte für veraltete TLS-Versionen umbenannt, neutrale Wortwahl in Texten und Doku — [Release-Notes](releases/v10.3.0.md) |
| **v10.2.0** | **Neue Webmail-Oberfläche.** Eine vereinfachte Befehlsleiste für Mail, Kalender und Kontakte, schwebende Bereiche über optionalen Hintergrundbildern, Favoriten und Datumsgruppen, E-Mail-Vorlagen, Suchvorschläge aus dem ganzen Postfach (Trigramm-Index), Tabellengröße wählen und Tabellen per „+“ erweitern, Kalendertermine nach „Anzeigen als“ (Abwesend lila), Terminplanungs-Assistent entfernt, Korrekturen an den Aufbewahrungsrichtlinien, Detailansicht der Nachrichtenablaufverfolgung (Verarbeitung, MX-Route, Hops) — [Release-Notes](releases/v10.2.0.md) |
| **v10.1.0** | **Neuer Verfassen-Bereich.** Abgehobene Karte, „Senden“ als einziger farbiger Split-Button oben links (Später senden, Wichtigkeit, Optionen), ruhige Symbole, Adresszeilen mit Avatar-Chips, Text mit höchstens 72 Zeichen pro Zeile, Formatleiste unten (ein-/ausblendbar, wird gemerkt). |
| **v10.0.0** | **Raum- und Gerätepostfächer entfernt** (Breaking). Raum- und Gerätepostfächer, ihre Buchungen und ihre eigenen Postfächer werden beim Start nach einem Pflicht-pg_dump nach `/data/backups` gelöscht (nur die stillgelegten Tabellen; jeder andere Datenverlust wird weiter verweigert); Mail an frühere Raumadressen erhält `550 5.1.1`; Raum-Teilnehmer werden wie Personen eingeladen; `/admin/resources`, EMS `resource-mailboxes` und `/calendar/rooms` antworten mit 404. Stattdessen ein freigegebenes Postfach oder ein freigegebener Kalender. Helm-Chart 3.0.0 (`app.schemaSync.backupClaim` oder `skipBackup` für das Rollout, wenn Räume existieren). |

### v9.x — Sicherheitshärtung & Mail-Logik

| Version | Highlights |
|---------|-----------|
| **v9.5.1** | **Fehlerbehebung.** „Protokolle & Dienste“ zeigt keine falsche MAPI-HTTPS-Warnung mehr, wenn Port 443 ein gültiges Zertifikat per SNI ausliefert; klarere Beschriftung des optionalen Schalters für TLS 1.0/1.1. |
| **v9.5.0** | **ActiveSync-Kalender / -Aufgaben / -Notizen / -Kontakte, Ordnerberechtigungen, auf Domains beschränkte Admins, zwischengespeicherter MAPI-Modus.** ActiveSync-Klassen Kalender, Aufgaben, Notizen und Kontakte in beide Richtungen (EAS 12.1–14.1); CalDAV-Aufgabenliste (VTODO); Kontakte mit mehreren Werten und Kontaktlisten (CardDAV), Kategorien für Notizen; Berechtigungen pro Ordner (Webmail, BCP, REST, IMAP-ACL); auf Domains beschränkte Admin-Rollen mit Schwärzung anderer Domains; zwischengespeicherter MAPI-Modus (ICS-Download / -Upload, Client-IDs bleiben, Konflikterkennung); Profilfotos; Räume beantworten Einladungen per Mail, Serieneinladungen für Räume pro Termin geprüft; barrierefreies und responsives Webmail; BCP-Bearbeitungsbereich, IDN-Anzeige; Backups mit Kontaktlisten, Wiederherstellung behält das Empfangsdatum; DMARC-Ausrichtung nach der Public Suffix List. Helm-Chart 2.3.0. |
| **v9.4.0** | **Überarbeitetes Webmail, MAPI over HTTP, Protokollzugriffs-Schalter.** MAPI over HTTP für Desktop-Mailprogramme (Opt-in, Online-Modus, Basic über TLS); Protokollzugriffs-Schalter pro Server / Domain / Postfach; ActiveSync 12.1 / 14.0 / 14.1; Echtzeit-Ereignisse (IMAP IDLE, JMAP-Push, Webmail-Live-Aktualisierung, Web Push, installierbares Webmail); Webmail mit App-Leiste, Befehlsleiste, Verfassen im Lesebereich mit Entwurfs-Tabs, schlankes Verfassen (Formatierungsleiste, Namen prüfen, Barrierefreiheitsprüfung, Vertraulichkeit); Kalender (Serienausnahmen, Terminplanungs-Assistent, Räume, Anzeigen als, Erinnerungen), Aufgaben und Nachverfolgungs-Flags; Postfachverwaltung (Auto-Mapping, Gesendet-Kopien, Mailfluss, Zugriffs-Audit); mitwandernde persönliche Einstellungen; Webmail-Richtlinien; Absenderlisten, Spoofing- und API-Ratenbegrenzungs-Einstellungen; TLS 1.0/1.1 für alte Clients (Opt-in) und Geräte-Relay; Zertifikats-Schlüssel verschlüsselt gespeichert. Das Empfängerlimit von Webmail / REST folgt jetzt der SMTP-Einstellung „max. Empfänger" (Standard 100). |
| **v9.3.0** | Branding (Produktname, Farben, Logos, Favicon, Login-Seite; SVG-Bereinigung); Let's Encrypt repariert (kein Hairpin-NAT nötig, echte Fehlergründe, Vorabprüfung, Staging) und Mail-Zertifikate wirken bei Zuweisung, mit Startreparatur und Anzeige je Port; freigegebene/delegierte Postfächer im Ordnerbereich des Webmails; Wiederherstellung aus gespeicherten Sicherungen, Systemsicherung (pg_dump), empfohlene Zeitpläne; Scanner-Erkennung blendet rspamd/ClamAV-Einstellungen aus, wenn nicht bereitgestellt. 2.462 Tests; e2e MinIO 166/166, Dateisystem 153/153. |
| **v9.2.0** | WCAG-2.2-AA-Farbtokens für Hell/Dunkel in Webmail und BCP (Theme-Guard-Test); jede BCP-Funktion live geprüft und korrigiert (SMTP-Verbindungslimits wirksam, Schutz des letzten Admins, Backup-Aufbewahrung, Teil-Speichern der Einstellungen); ClamAV-Richtlinien, Status und EICAR-Selbsttest; Release-Notes aus CHANGELOG.md. 2.176 Tests; e2e MinIO 135/135, Dateisystem 130/130. |
| **v9.1.0** | Shared Mailboxes und delegierte Postfächer per IMAP (Namespaces `Shared/`, `Other Users/`, echte ACL-Rechte, sofortiger Rechteentzug); References-Header gespeichert + vollständiges RFC-5256-THREAD=REFERENCES; gelöschte Elemente in freigegebenen/delegierten Postfächern wiederherstellen; Quota der Shared Mailbox; Apple-Profil-Ticket für iOS; Helm-Chart 2.0.1 auf kind getestet (`scripts/k8s-e2e.sh`); Backup-Rechte gehärtet. 2.021 Tests; e2e MinIO 135/135, Dateisystem 130/130. |
| **v9.0.0** | **OWASP-Härtung + erweiterte Mail-Logik** (Breaking). OWASP/ASVS-Audit in vier Bereichen und zwei Review-Runden, alle Befunde mit Tests behoben. Gemeinsame Login-Sperre für Web und Mail, HttpOnly-Refresh-Cookies, SSE-Tickets, DMARC/SPF auf der echten Sitzung mit Schutz der eigenen Domain, ReDoS-sichere Regeln, DoS-Grenzen vor der Anmeldung, SSRF-Schutz, HMAC-signierte Audit-Exporte, verschlüsselte Backups, Schema-Sync ohne stillen Datenverlust, gehärtete Container, signierte CI-Images. SMTP DSN/CHUNKING/SMTPUTF8, 48 h Zustellversuche mit Verzögerungsmeldung; IMAP QRESYNC/SORT/THREAD/ACL/COMPRESS; Quota-Stufen, gelöschte Elemente wiederherstellen (30 Tage), Abwesenheitsnotiz einmal pro Zeitraum, Server-Entwürfe + Rückgängig-Senden; Webmail-Tastenkürzel, Rückgängig, Suchoperatoren; BCP-Rechte-Tabelle + einheitliche Listen; Thunderbird-Autoconfig + Apple-Profil; Compose-Varianten minimal/full; Helm 2.0.0. 1.894 Tests; e2e MinIO 135/135, Dateisystem 130/130. |

### v8.x — Protokoll-Konformität

| Version | Highlights |
|---------|-----------|
| **v8.0.0** | **Protokoll-Konformität** (Breaking). Alle Protokolle gegen RFC/MS-Spezifikation und Clean Code geprüft; alle Befunde mit Tests behoben. SMTP-Ergebnisse pro Empfänger, geprüftes Smarthost-TLS, RFC-3464-Bounces; IMAP-Sequenznummern pro Sitzung, modified UTF-7; POP3 atomares QUIT + Maildrop-Sperre; JMAP vollständige Absender-Policy, seitenweises `/changes`; CalDAV/CardDAV-Discovery + Filter; ActiveSync 14.1 (AirSyncBase, ItemOperations, Search, MeetingResponse, Pflicht-Policy-Key, Remote-Wipe). Lokaler Speicher auf Docker-Volume, S3 mit TLS, `coremail storage migrate`. Geänderte Zugangsdaten schließen offene Sitzungen sofort. Neues Helm-Chart 1.0.0. Ende-zu-Ende getestet (MinIO 131/131, Dateisystem 126/126). |

### v7.x — Sicher ab Werk

| Version | Highlights |
|---------|-----------|
| **v7.0.0** | **Sicher ab Werk** (Breaking). Mailprogramme: App-Passwörter bei Zwei-Faktor-Anmeldung Pflicht, Zugangsdaten nur nach TLS (IMAP STARTTLS, POP3 STLS, SMTP 587), gemeinsame Brute-Force-Sperre. Web/Admin: gehashte, rotierende Sessions mit Widerruf, gehärtete MFA (Backup-Codes, WebAuthn, verschlüsselte TOTP-Secrets), RBAC pro Bereich, Setup-Token, `TRUST_PROXY`, keine Abstürze durch fehlerhafte Requests. Originalmails gespeichert und byte-genau ausgeliefert, atomare UID/modSeq-Vergabe. Neu: OIDC-SSO, LDAP/AD-Login + Sync, automatische Zertifikatserneuerung, Abwesenheitsnotiz, S/MIME-Prüfung, IMAP SEARCH/Literale, CalDAV REPORT + Serientermine, Quarantäne-Freigabe. Entfernt: EWS. MinIO-Image jetzt `pgsty/minio` (gepinnt). Ende-zu-Ende getestet (95/95). |

### v6.x — Sicherheit & Aufräumen

| Version | Highlights |
|---------|-----------|
| **v6.0.0** | **Sicherheits- und Aufräum-Release** nach vollständigem Code-Review. Behoben: Token-Prüfung (Refresh-Tokens nicht mehr als Access-Token gültig, ungültige Tokens bringen keine Dienste mehr zum Absturz), JMAP-Prototype-Pollution, Bcc-Leck und Delegationsrechte, XSS in Shared Mailboxes, Zugriff auf fremde Postfächer (Posteingangsregeln, EWS ResolveNames), SMTP-Befehlsinjektion nach zu großem DATA, IMAP UID FETCH/STORE/EXPUNGE, verlorene ActiveSync-/EWS-Mails, DKIM für Port 465/587, Spamfilter-Verbindungsprüfung, Aufbewahrung nach Zustellzeit. Entfernt: ungenutzte storage-api, PowerShell-Stub, tote BCP-Seiten, OpenTelemetry-Module. EWS hat einen eigenen Schalter. Automatisierte Tests für jeden Fix. |

### v5.x — IMAP4rev2 + RFC-Compliance + Stack-Slim-down

| Version | Highlights |
|---------|-----------|
| **v5.9.0** | **Repository komplett auf Englisch**: README, CHANGELOG, Doku, Code- und Infra-Kommentare, CLI-Ausgaben; deutsches README bleibt als `README.de.md`. Enthält die v5.8.0-Features als erstes veröffentlichtes Image (`magpeek/coremail-app:5.9.0`). |
| **v5.8.0** | **Admin-CLI `coremail`** (neues Paket `cli`, im Image unter `/usr/local/bin/coremail`): Benutzer/Postfächer/Shared Mailboxes anzeigen, anlegen, löschen; Konnektoren SMTP/IMAP/POP3/JMAP/EWS ein-/ausschalten, Listener-Ports/TLS; SMTP-Banner; Zertifikate (Self-Signed, Let's Encrypt, aktivieren, erneuern). **Neue `docker-compose.yml`**: nur die nötigen Parameter, Pflichtwerte mit Startabbruch-Prüfung, `setup.sh` erzeugt die `.env`. |
| **v5.7.1** | **JMAP-Server** — neues Paket `jmap-server` (Port 3006): RFC 8620 Core, 8621 Mail (Mailbox/Email/Thread/Identity/EmailSubmission/SearchSnippet/VacationResponse), 8887 WebSocket, 9404 Blob, 9425 Quota, 9670 Principals/Sharing, 9749 VAPID. Discovery `/.well-known/jmap`, Push via EventSource + WebSocket, Schalter im BCP (Default an). Siehe [docs/jmap.md](jmap.md). |
| **v5.7.0** | Build-Härtung: pnpm auf 11 gepinnt, 70 veraltete `src/*.js`-Artefakte entfernt, `noEmit` in Frontend-tsconfigs. |
| **v5.6.1** | **Verteilergruppen (DistributionGroups) komplett entfernt** — selten genutzt, Use-Case besser mit Shared Mailboxes (Team-Postfächer) oder externem Listserv-Tool gelöst. Schema-Drop von 2 Tabellen + Enum, BCP-Page entfernt, EMS-Cmdlets entfernt. |
| **v5.6.0** | **OAuth2 / Modern Auth komplett aus dem Stack entfernt** (~970 LOC + 4 Prisma-Tabellen). XOAUTH2 hat keine Mainstream-Client-UI für Server anderer Anbieter. JWT zurück auf HS256 (`JWT_SECRET`). Mail-Clients nutzen App-Passwörter, MWA/BCP Session-JWTs. |
| **v5.5.0** | **IMAP4rev2** (RFC 9051) compliance: STARTTLS + AUTHENTICATE SASL + UNSELECT + ID. Entscheidung gegen XOAUTH2 dokumentiert. |
| **v5.4.0** | Einrichtung von Desktop-Clients vereinfacht: IMAP-Konto, Kalender/Kontakte via CalDAV/CardDAV. |
| **v5.3.5** | IMAP FETCH komplett rewritten: ENVELOPE-Bug fixed (NIL-Listen RFC 3501 §7.4.2), echte BODYSTRUCTURE statt BODY[TEXT], INTERNALDATE, BODY[]/BODY[HEADER]/BODY.PEEK[*]/RFC822-Varianten |
| **v5.3.1** | IMAP vollständige Command-Suite: CREATE, DELETE, RENAME, APPEND, COPY, UID COPY, MOVE, UID MOVE, SEARCH, UID SEARCH, CLOSE, CHECK. UID-Compound-Dispatcher-Bug fixed. POP3 App-Password + Byte-Stuffing fix. |
| **v5.2.19** | parseLine empty-quoted-string fix (`LIST "" "*"`) — Mac Mail/iOS Mail/Thunderbird konnten ihre Ordnerliste nie über LIST holen |
| **v5.2.18** | IMAP SPECIAL-USE + LSUB + NAMESPACE + STATUS für Mac Mail / iOS Mail |

### v3.18.x — Feature-Polish & Production-Hardening

| Version | Highlights |
|---------|-----------|
| **v3.18.40** | Setup-Seite für externe Clients im Webmail (CalDAV-Synchronizer-Anleitung) |
| **v3.18.36** | Hostname-Auto-Derive für alle Domains generisch + Bilder-Privacy-Banner gehärtet |
| **v3.18.30** | BigInt-Crash-Fix + Audit-Toggle + Audit-Translations |
| **v3.18.25** | Calendar-Invitations iMIP/iTIP (RFC 6047/5546) — Annehmen/Ablehnen-Buttons in gängigen Mail-Clients |
| **v3.18.18** | CalDAV-URL-Anzeige im Share-Dialog + Toolbar-Share-Button |
| **v3.18.14** | Kalender teilen mit READ/WRITE-Permission + Sidebar-Sektion „Geteilt mit mir" |
| **v3.18.11** | MWA Globales Adressbuch (GAL-Browser) mit Tabs „Mein/Globales Adressbuch" |
| **v3.18.10** | Bilder-Privacy-Banner — externe `<img>` blockiert bis Bestätigung |
| **v3.18.7** | Audit-Log v2: Filter + PDF + SHA-256 + Stats + Anomalien + Meta-Logging |
| **v3.18.5** | eDiscovery & Legal Hold komplett entfernt |
| **v3.18.4** | Signaturen Rich-Text-Editor (Tiptap) mit Bildern/Links/Schriften (10 Fonts) |
| **v3.18.0** | Posteingangsregeln mit Bedingungen, Aktionen und Ausnahmen — Forward/Redirect via BullMQ |

### v3.17.x — Infrastruktur-Festigung

| Version | Highlights |
|---------|-----------|
| **v3.17.0** | Integrierter HTTPS-Proxy (Port 443, Hot-Reload via Redis, BCP → SSL/TLS-Verwaltung) |
| **v3.16.6** | Empfänger-Autocomplete im Compose + Resizable Panels + Ansicht-Einstellungen |
| **v3.15.0** | DNS-Hardening: trusted Resolver (8.8.8.8/1.1.1.1/9.9.9.9) + Cross-Validation |
| **v3.14.0** | Pentest-Fixes: SMTP Brute-Force-Schutz + Rate-Limiting + Fail2Ban + Firewall |
| **v3.13.0** | SMTP-Audit: 5 kritische Bugs gefixt + IANA-Zeitzonen + Webmail in MWA umbenannt |
| **v3.11.0** | Aufbewahrungsrichtlinien: DPT/RPT/Personal-Tags + Aufbewahrungs-Hintergrunddienst |
| **v3.5.5** | MWA jetzt direkt unter `/` (statt `/owa/`) |
| **v3.2.3** | Admin-Panel umbenannt: ECP → BCP, Pfad `/ecp/` → `/bcp/` |
| **v2.1.19** | Grafana + Prometheus aus Stack entfernt; Synology-Compose um rspamd + clamav ergänzt |
