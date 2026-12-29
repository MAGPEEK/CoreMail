/**
 * Audit log (12.3): what an action code says in plain words, and the changes of an entry as readable lines.
 *
 * Codes are `<thing>.<verb>`: written by hand (`backup.schedule.create`) or by the audit middleware from the route
 * (`certificates.put`). THINGS × VERBS covers the regular ones, EXACT the rest; an unknown code is shown as it is.
 * Pure, unit-tested.
 */
type Text = readonly [de: string, en: string];
export type AuditLang = 'de' | 'en';

const VERBS: Record<string, Text> = {
  post: ['angelegt', 'created'], create: ['angelegt', 'created'],
  put: ['geändert', 'changed'], patch: ['geändert', 'changed'], update: ['geändert', 'changed'], updated: ['geändert', 'changed'],
  delete: ['gelöscht', 'deleted'], remove: ['entfernt', 'removed'], revoke: ['widerrufen', 'revoked'],
  get: ['abgerufen', 'viewed'], leave: ['verlassen', 'left'],
};

const THINGS: Record<string, Text> = {
  // server, services
  settings: ['Einstellungen', 'Settings'],
  'settings.org': ['Organisationseinstellungen', 'Organisation settings'],
  'settings.mail': ['Mail-Einstellungen', 'Mail settings'],
  'settings.security': ['Sicherheitseinstellungen', 'Security settings'],
  'security.settings': ['Sicherheitseinstellungen', 'Security settings'],
  'settings.maintenance': ['Wartungsmodus', 'Maintenance mode'],
  'settings.mfa-policy': ['Regel für mehrstufige Anmeldung', 'Multi-factor policy'],
  'settings.passkey-policy': ['Passkey-Regel', 'Passkey policy'],
  'authentication.passkeys': ['Passkey-Regel', 'Passkey policy'],
  'authentication.passkeys.domains': ['Passkey-Regel einer Domain', 'Passkey policy of a domain'],
  'mailboxes.passkey-policy': ['Passkey-Regel eines Postfachs', 'Passkey policy of a mailbox'],
  'mailbox.passkey-policy': ['Passkey-Regel eines Postfachs', 'Passkey policy of a mailbox'],
  'settings.password-reset': ['Passwort-Zurücksetzung', 'Password reset settings'],
  'settings.self-registration': ['Selbstregistrierung', 'Self-registration settings'],
  'self-registration.settings': ['Selbstregistrierung', 'Self-registration settings'],
  'settings.self-registration.invite': ['Einladung', 'Invitation'],
  'self-registration.invites': ['Einladung', 'Invitation'],
  'settings.device-relay': ['Geräte-Relay', 'Device relay'],
  'smtp-config.device-relay': ['Geräte-Relay', 'Device relay'],
  'settings.send-rate': ['Sendelimit', 'Send limit'],
  'smtp-config.send-rate': ['Sendelimit', 'Send limit'],
  'smtp-config.settings': ['Einstellungen für ausgehende Mail', 'Outbound mail settings'],
  'gateway.settings': ['SMTP-Gateway', 'SMTP gateway'],
  'settings.imap-shared-delimiter': ['IMAP-Trennzeichen geteilter Postfächer', 'IMAP delimiter of shared mailboxes'],
  'services.imap-namespaces': ['IMAP-Ordner geteilter Postfächer', 'IMAP folders of shared mailboxes'],
  'settings.log-retention': ['Aufbewahrung der Protokolle', 'Log retention'],
  'settings.log-forwarding': ['Log-Weiterleitung', 'Log forwarding'],
  'settings.protocol-access': ['Protokollzugriff', 'Protocol access'],
  'protocol-access': ['Protokollzugriff', 'Protocol access'],
  'protocol-access.domains': ['Protokollzugriff einer Domain', 'Protocol access of a domain'],
  'protocol-access.users': ['Protokollzugriff eines Postfachs', 'Protocol access of a mailbox'],
  'settings.webmail-policy': ['Webmail-Regel', 'Webmail policy'],
  'webmail-policies': ['Webmail-Regel', 'Webmail policy'],
  'webmail-policies.domains': ['Webmail-Regel einer Domain', 'Webmail policy of a domain'],
  'webmail-policies.users': ['Webmail-Regel eines Postfachs', 'Webmail policy of a mailbox'],
  'settings.branding': ['Branding', 'Branding'],
  branding: ['Branding', 'Branding'],
  'branding.assets': ['Branding-Bild', 'Branding image'],
  'servers.settings': ['Servereinstellungen', 'Server settings'],
  services: ['Diensteinstellung', 'Service setting'],
  'services.https-tls': ['TLS-Einstellung für HTTPS', 'TLS setting for HTTPS'],
  'services.listeners': ['Dienst-Port', 'Service port'],
  'mcp.settings': ['KI-Schnittstelle', 'AI interface'],
  'mcp.token': ['Token der KI-Schnittstelle', 'AI interface token'],
  'mcp.tokens': ['Token der KI-Schnittstelle', 'AI interface token'],
  'sso.providers': ['Single-Sign-on-Anbieter', 'Single sign-on provider'],
  ldap: ['LDAP-Verzeichnis', 'LDAP directory'],
  'logs.levels': ['Protokollstufe', 'Log level'],
  'queues.jobs': ['Nachricht in der Warteschlange', 'Queued message'],
  'queues.settings': ['Einstellungen der Warteschlange', 'Queue settings'],
  connectors: ['Connector', 'Connector'],
  // recipients
  mailboxes: ['Postfach', 'Mailbox'], mailbox: ['Postfach', 'Mailbox'], 'ems.mailboxes': ['Postfach', 'Mailbox'],
  'mailboxes.photo': ['Profilbild', 'Profile photo'], 'mailbox.photo': ['Profilbild', 'Profile photo'],
  'mailboxes.passkeys': ['Passkey eines Postfachs', 'Passkey of a mailbox'],
  'mailboxes.mail-flow': ['Nachrichtenfluss eines Postfachs', 'Mail flow of a mailbox'],
  'mailbox.mailflow': ['Nachrichtenfluss eines Postfachs', 'Mail flow of a mailbox'],
  'shared-mailboxes.mail-flow': ['Nachrichtenfluss eines freigegebenen Postfachs', 'Mail flow of a shared mailbox'],
  'mailboxes.quota-defaults': ['Standard-Speicherplatz', 'Default quota'],
  'mailbox.quota-defaults': ['Standard-Speicherplatz', 'Default quota'],
  'mailboxes.folders.permissions': ['Ordnerberechtigung', 'Folder permission'],
  'shared-mailboxes.folders.permissions': ['Ordnerberechtigung', 'Folder permission'],
  'mailbox.folder.permission': ['Ordnerberechtigung', 'Folder permission'],
  'shared-mailboxes': ['Freigegebenes Postfach', 'Shared mailbox'],
  aliases: ['E-Mail-Alias', 'Email alias'], 'mailboxes.aliases': ['E-Mail-Alias', 'Email alias'], 'shared-mailboxes.aliases': ['E-Mail-Alias', 'Email alias'],
  domains: ['Domain', 'Domain'], domain: ['Domain', 'Domain'], 'ems.accepted-domains': ['Domain', 'Domain'],
  'organisation.address-lists': ['Adressliste', 'Address list'],
  'organisation.sharing-policies': ['Freigaberegel', 'Sharing policy'],
  'mobile.devices': ['Mobilgerät', 'Mobile device'],
  // mail flow, protection
  'transport-rules': ['Transportregel', 'Transport rule'], 'ems.transport-rules': ['Transportregel', 'Transport rule'],
  quarantine: ['Quarantäne-Nachricht', 'Quarantined message'],
  'security.clamav': ['Virenschutz', 'Virus protection'], 'settings.clamav': ['Virenschutz', 'Virus protection'],
  'security.spoofing': ['Schutz vor gefälschten Absendern', 'Spoofing protection'],
  'settings.spoofing': ['Schutz vor gefälschten Absendern', 'Spoofing protection'],
  'security.dnsbl': ['Sperrliste (DNSBL)', 'Block list (DNSBL)'],
  'security.sender-lists': ['Absenderliste', 'Sender list'], 'security.sender-list': ['Absenderliste', 'Sender list'],
  'security.protection.settings': ['Angriffsschutz', 'Attack protection'],
  'security.protection.rules': ['IP-Regel', 'IP rule'], 'security.ip-rule': ['IP-Regel', 'IP rule'],
  'security.attacks': ['Eintrag im Angriffsschutz', 'Attack protection entry'],
  // certificates
  certificates: ['Zertifikat', 'Certificate'],
  // backup, retention
  'backups.schedules': ['Sicherungsplan', 'Backup schedule'], 'backup.schedule': ['Sicherungsplan', 'Backup schedule'], schedules: ['Sicherungsplan', 'Backup schedule'],
  'backups.jobs': ['Sicherung', 'Backup'], 'backup.job': ['Sicherung', 'Backup'], jobs: ['Sicherung', 'Backup'], backups: ['Sicherung', 'Backup'],
  'backups.archive': ['Sicherungsdatei', 'Backup file'], 'backup.archive': ['Sicherungsdatei', 'Backup file'], archive: ['Sicherungsdatei', 'Backup file'],
  'backups.settings.copy-target': ['Externer Speicher für Sicherungen', 'External backup storage'],
  'backup.copy-target': ['Externer Speicher für Sicherungen', 'External backup storage'],
  'backups.settings.storage': ['Verfügbarer Speicher für Sicherungen', 'Space for backups'],
  'backup.budget': ['Verfügbarer Speicher für Sicherungen', 'Space for backups'],
  'backups.settings.retention': ['Aufbewahrung der Sicherungen', 'Backup retention'],
  'backup.retention': ['Aufbewahrung der Sicherungen', 'Backup retention'],
  'compliance.retention': ['Aufbewahrungsregel', 'Retention policy'], 'retention.policy': ['Aufbewahrungsregel', 'Retention policy'],
  'compliance.retention.tags': ['Aufbewahrungs-Tag', 'Retention tag'], 'retention.tags': ['Aufbewahrungs-Tag', 'Retention tag'], tags: ['Aufbewahrungs-Tag', 'Retention tag'],
  'compliance.retention.assignments': ['Zuordnung einer Aufbewahrungsregel', 'Assignment of a retention policy'],
  // users
  'tasks.list.share': ['Freigabe einer Aufgabenliste', 'Share of a task list'], 'notes.notebook.share': ['Freigabe eines Notizbuchs', 'Share of a notebook'],
  'calendar.share': ['Kalenderfreigabe', 'Calendar share'],
  rule: ['Regel', 'Rule'],
  roles: ['Rolle', 'Role'],
  'user.app-password': ['App-Passwort', 'App password'],
  'user.mfa.trusted-device': ['Vertrauenswürdiges Gerät', 'Trusted device'],
  'mfa.trusted-devices': ['Vertrauenswürdige Geräte', 'Trusted devices'],
  'user-mfa.trusted-devices': ['Vertrauenswürdige Geräte', 'Trusted devices'],
  'user-mfa': ['Mehrstufige Anmeldung eines Kontos', 'Multi-factor sign-in of an account'],
  passkey: ['Passkey', 'Passkey'],
  'smime.ca': ['Zertifizierungsstelle für E-Mail', 'Mail certificate authority'],
  'smime.settings': ['Einstellungen für E-Mail-Zertifikate', 'Mail certificate settings'],
};

const EXACT: Record<string, Text> = {
  'audit.enabled': ['Audit-Log eingeschaltet', 'Audit log turned on'],
  'audit.disabled': ['Audit-Log ausgeschaltet', 'Audit log turned off'],
  'audit-log.export.csv.get': ['Audit-Log exportiert (CSV)', 'Audit log exported (CSV)'],
  'audit-log.export.json.get': ['Audit-Log exportiert (JSON)', 'Audit log exported (JSON)'],
  'audit-log.export.jsonl.get': ['Audit-Log exportiert (JSON Lines)', 'Audit log exported (JSON Lines)'],
  'audit-log.export.pdf.get': ['Audit-Log exportiert (PDF)', 'Audit log exported (PDF)'],
  'audit-log.verify-export.post': ['Export-Signatur geprüft', 'Export signature checked'],
  'audit-log.anomalies.get': ['Auffälligkeiten abgerufen', 'Anomalies viewed'],
  'anomalies.get': ['Auffälligkeiten abgerufen', 'Anomalies viewed'],
  'dashboard.get': ['Dashboard abgerufen', 'Dashboard viewed'], 'logs.get': ['Systemprotokoll abgerufen', 'System log viewed'],
  'message-trace.export.get': ['Nachrichtenverfolgung exportiert', 'Message trace exported'],
  // sign-in
  'auth.login': ['Angemeldet', 'Signed in'],
  'auth.login_failed': ['Anmeldung fehlgeschlagen', 'Sign-in failed'],
  'auth.logout': ['Abgemeldet', 'Signed out'],
  'auth.mfa_enabled': ['Mehrstufige Anmeldung eingeschaltet', 'Multi-factor sign-in turned on'],
  'auth.mfa_disabled': ['Mehrstufige Anmeldung ausgeschaltet', 'Multi-factor sign-in turned off'],
  'auth.password-change': ['Passwort geändert', 'Password changed'],
  'auth.password-reset.admin': ['Passwort durch Admin zurückgesetzt', 'Password reset by an admin'],
  'auth.password-reset.request': ['Passwort-Zurücksetzung angefordert', 'Password reset requested'],
  'auth.password-reset.complete': ['Passwort zurückgesetzt', 'Password reset'],
  'auth.password-reset.refused': ['Passwort-Zurücksetzung abgelehnt', 'Password reset refused'],
  'auth.password-reset.mfa-failed': ['Passwort-Zurücksetzung: Code falsch', 'Password reset: wrong code'],
  'auth.recovery-email.request': ['Wiederherstellungsadresse angefordert', 'Recovery address requested'],
  'auth.recovery-email.confirm': ['Wiederherstellungsadresse bestätigt', 'Recovery address confirmed'],
  'auth.recovery-email.remove': ['Wiederherstellungsadresse entfernt', 'Recovery address removed'],
  'auth.account-link.refused': ['Verknüpfung eines Kontos abgelehnt', 'Account link refused'],
  'auth.register.active': ['Konto selbst registriert', 'Account self-registered'],
  'auth.register.pending': ['Registrierung wartet auf Freigabe', 'Registration waiting for approval'],
  'auth.register.approve': ['Registrierung freigegeben', 'Registration approved'],
  'auth.register.reject': ['Registrierung abgelehnt', 'Registration rejected'],
  'self-registration.pending.approve.post': ['Registrierung freigegeben', 'Registration approved'],
  'self-registration.pending.reject.post': ['Registrierung abgelehnt', 'Registration rejected'],
  'session.revoke': ['Sitzung beendet', 'Session ended'],
  'mailbox.sessions.revoke': ['Sitzungen beendet', 'Sessions ended'],
  'mailboxes.revoke-sessions.post': ['Sitzungen beendet', 'Sessions ended'],
  'user.role': ['Rolle geändert', 'Role changed'],
  'user.role.change': ['Rolle geändert', 'Role changed'],
  'user.role.scope': ['Zuständigkeit eines Admins geändert', 'Scope of an admin changed'],
  'organisation.role-assignments.put': ['Rolle geändert', 'Role changed'],
  'organisation.role-assignments.scope.put': ['Zuständigkeit eines Admins geändert', 'Scope of an admin changed'],
  'user.mfa.totp.enable': ['Authenticator-App eingerichtet', 'Authenticator app set up'],
  'user.mfa.totp.disable': ['Authenticator-App entfernt', 'Authenticator app removed'],
  'user.mfa.backup-codes.generate': ['Backup-Codes neu erzeugt', 'Backup codes generated'],
  'mfa.policy.override': ['Regel für mehrstufige Anmeldung überschrieben', 'Multi-factor policy overridden'],
  'mailbox.mfa.reset': ['Mehrstufige Anmeldung zurückgesetzt', 'Multi-factor sign-in reset'],
  'mailboxes.mfa-reset.post': ['Mehrstufige Anmeldung zurückgesetzt', 'Multi-factor sign-in reset'],
  'passkey.register': ['Passkey eingerichtet', 'Passkey set up'],
  'passkey.security_key_register': ['Sicherheitsschlüssel eingerichtet', 'Security key set up'],
  'passkey.recovery_register': ['Passkey nach Wiederherstellung eingerichtet', 'Passkey set up after recovery'],
  'passkey.admin_remove': ['Passkey durch Admin entfernt', 'Passkey removed by an admin'],
  'passkey.admin_remove_all': ['Alle Passkeys durch Admin entfernt', 'All passkeys removed by an admin'],
  'mailbox.passkeys.remove-all': ['Alle Passkeys durch Admin entfernt', 'All passkeys removed by an admin'],
  'passkey.admin_reset_mfa': ['Mehrstufige Anmeldung zurückgesetzt', 'Multi-factor sign-in reset'],
  'passkey.admin_recovery_issue': ['Wiederherstellungscode für Passkey ausgestellt', 'Passkey recovery code issued'],
  'mailboxes.passkey-recovery.post': ['Wiederherstellungscode für Passkey ausgestellt', 'Passkey recovery code issued'],
  'passkey.counter_regression': ['Passkey abgelehnt: Zähler zu niedrig', 'Passkey refused: counter too low'],
  'passkey.backup_eligibility_changed': ['Passkey abgelehnt: Eigenschaften geändert', 'Passkey refused: properties changed'],
  'passkey.migration_duplicate': ['Passkey bei der Übernahme doppelt', 'Passkey duplicated in the migration'],
  'passkey.migration_pending': ['Passkey noch nicht übernommen', 'Passkey not migrated yet'],
  // mail certificates
  'smime.preferences.update': ['Eigene S/MIME-Einstellungen geändert', 'Own S/MIME settings changed'],
  'smime.contact.accept': ['Zertifikat eines Kontakts angenommen', 'Certificate of a contact accepted'],
  'smime.contact.delete': ['Zertifikat eines Kontakts entfernt', 'Certificate of a contact removed'],
  'smime.ca.renew': ['CA-Zertifikat für E-Mail erneuert', 'Mail CA certificate renewed'],
  'smime.ca.renew.post': ['CA-Zertifikat für E-Mail erneuert', 'Mail CA certificate renewed'],
  'smime.issue-all': ['Fehlende E-Mail-Zertifikate ausgestellt', 'Missing mail certificates issued'],
  'smime.issue-all.post': ['Fehlende E-Mail-Zertifikate ausgestellt', 'Missing mail certificates issued'],
  'smime.key.issue': ['E-Mail-Zertifikat ausgestellt', 'Mail certificate issued'],
  'smime.key.renew': ['E-Mail-Zertifikat erneuert', 'Mail certificate renewed'],
  'smime.key.import': ['E-Mail-Zertifikat importiert', 'Mail certificate imported'],
  'smime.key.revoke': ['E-Mail-Zertifikat widerrufen', 'Mail certificate revoked'],
  'smime.key.export': ['E-Mail-Zertifikat mit Schlüssel exportiert', 'Mail certificate exported with its key'],
  'smime.key.delete': ['Schlüssel eines E-Mail-Zertifikats gelöscht', 'Key of a mail certificate deleted'],
  'smime.mailboxes.issue.post': ['E-Mail-Zertifikat ausgestellt', 'Mail certificate issued'],
  'smime.shared-mailboxes.issue.post': ['E-Mail-Zertifikat ausgestellt', 'Mail certificate issued'],
  'smime.mailboxes.import.post': ['E-Mail-Zertifikat importiert', 'Mail certificate imported'],
  'smime.shared-mailboxes.import.post': ['E-Mail-Zertifikat importiert', 'Mail certificate imported'],
  'smime.keys.revoke.post': ['E-Mail-Zertifikat widerrufen', 'Mail certificate revoked'],
  'smime.keys.export.post': ['E-Mail-Zertifikat mit Schlüssel exportiert', 'Mail certificate exported with its key'],
  'smime.keys.key.delete': ['Schlüssel eines E-Mail-Zertifikats gelöscht', 'Key of a mail certificate deleted'],
  // server
  'gateway.settings_updated': ['SMTP-Gateway geändert', 'SMTP gateway changed'],
  'settings.legacy-tls.enabled': ['Alte TLS-Versionen erlaubt', 'Old TLS versions allowed'],
  'settings.legacy-tls.disabled': ['Alte TLS-Versionen gesperrt', 'Old TLS versions blocked'],
  'compliance.log-forwarding.test.post': ['Testereignis der Log-Weiterleitung gesendet', 'Log forwarding test event sent'],
  'servers.settings.derive.post': ['Server-Adressen neu abgeleitet', 'Server addresses derived again'],
  'servers.restart.post': ['Server neu gestartet', 'Server restarted'], 'server.restart': ['Server neu gestartet', 'Server restarted'],
  'services.restart.post': ['Dienst neu gestartet', 'Service restarted'],
  'services.listeners.toggle.patch': ['Dienst-Port ein- oder ausgeschaltet', 'Service port turned on or off'],
  'services.listeners.restore-defaults.post': ['Dienst-Ports auf Standard gesetzt', 'Service ports reset to defaults'],
  'branding.reset.post': ['Branding zurückgesetzt', 'Branding reset'],
  'connectors.toggle.patch': ['Connector ein- oder ausgeschaltet', 'Connector turned on or off'],
  'ldap.sync.post': ['LDAP-Verzeichnis abgeglichen', 'LDAP directory synchronised'], 'ldap.sync.force': ['LDAP-Abgleich erzwungen', 'LDAP sync forced'],
  'ldap.test.post': ['LDAP-Verbindung getestet', 'LDAP connection tested'],
  'sso.providers.test.post': ['Single-Sign-on-Anbieter getestet', 'Single sign-on provider tested'],
  'sso.test-discovery.post': ['Single-Sign-on-Adresse getestet', 'Single sign-on address tested'],
  'logs.acknowledge': ['Meldungen im Systemprotokoll bestätigt', 'System log entries acknowledged'],
  'logs.acknowledge.post': ['Meldungen im Systemprotokoll bestätigt', 'System log entries acknowledged'],
  'logs.purge.delete': ['Systemprotokoll bereinigt', 'System log cleaned up'],
  'logs.levels.delete': ['Protokollstufe zurückgesetzt', 'Log level reset'],
  'queues.flush.post': ['Nachrichten aus der Warteschlange gelöscht', 'Queued messages deleted'],
  'queues.retry.post': ['Warteschlange erneut versucht', 'Queue retried'],
  'queues.jobs.retry.post': ['Nachricht erneut gesendet', 'Message retried'],
  'queues.retry-failed.post': ['Fehlgeschlagene Nachrichten erneut gesendet', 'Failed messages retried'],
  'smtp-config.test-smarthost.post': ['Smarthost getestet', 'Smarthost tested'],
  'storage.check.post': ['Mail-Speicher geprüft', 'Mail storage checked'],
  'storage.migrate.post': ['Umzug des Mail-Speichers gestartet', 'Mail storage migration started'],
  'storage.migrate.cancel.post': ['Umzug des Mail-Speichers abgebrochen', 'Mail storage migration cancelled'],
  'setup.secrets.download': ['Datei mit Geheimnissen heruntergeladen', 'Secrets file downloaded'],
  'setup.certificate.https': ['Zertifikat für HTTPS gesetzt (Einrichtung)', 'Certificate set for HTTPS (setup)'],
  'setup.certificate.issue': ['Zertifikat angefordert (Einrichtung)', 'Certificate requested (setup)'],
  'setup.certificate.preflight': ['Zertifikat vorab geprüft (Einrichtung)', 'Certificate pre-checked (setup)'],
  'setup-state.certificate-hint.dismiss.post': ['Hinweis zum Zertifikat ausgeblendet', 'Certificate hint dismissed'],
  // certificates
  'certificate.protocol.switch': ['Zertifikat eines Dienstes gewechselt', 'Certificate of a service switched'],
  'certificate.sni.switch': ['Dienste eines Zertifikats geändert', 'Services of a certificate changed'],
  'certificates.activate-https.post': ['Zertifikat für HTTPS aktiviert', 'Certificate activated for HTTPS'], 'activate-https.post': ['Zertifikat für HTTPS aktiviert', 'Certificate activated for HTTPS'],
  'certificates.activate-https.delete': ['Zertifikat für HTTPS deaktiviert', 'Certificate deactivated for HTTPS'], 'activate-https.delete': ['Zertifikat für HTTPS deaktiviert', 'Certificate deactivated for HTTPS'],
  'certificates.activate-protocol.post': ['Zertifikat für Mail-Dienste aktiviert', 'Certificate activated for mail services'], 'activate-protocol.post': ['Zertifikat für Mail-Dienste aktiviert', 'Certificate activated for mail services'],
  'certificates.https-check.post': ['HTTPS-Erreichbarkeit geprüft', 'HTTPS reachability checked'],
  'certificates.letsencrypt.post': ["Zertifikat von Let's Encrypt angefordert", "Certificate requested from Let's Encrypt"], 'letsencrypt.post': ["Zertifikat von Let's Encrypt angefordert", "Certificate requested from Let's Encrypt"],
  'certificates.preflight.post': ['Zertifikat vorab geprüft', 'Certificate pre-checked'],
  'certificates.renew.post': ['Erneuerung des Zertifikats gestartet', 'Certificate renewal started'], 'renew.post': ['Erneuerung des Zertifikats gestartet', 'Certificate renewal started'],
  'certificates.self-signed.post': ['Selbst signiertes Zertifikat erzeugt', 'Self-signed certificate created'], 'self-signed.post': ['Selbst signiertes Zertifikat erzeugt', 'Self-signed certificate created'],
  'certificates.upload.post': ['Zertifikat hochgeladen', 'Certificate uploaded'], 'upload.post': ['Zertifikat hochgeladen', 'Certificate uploaded'],
  // domains
  'domains.activate-dkim.post': ['Neuer DKIM-Schlüssel aktiviert', 'New DKIM key activated'], 'activate-dkim.post': ['Neuer DKIM-Schlüssel aktiviert', 'New DKIM key activated'],
  'domains.regenerate-dkim.post': ['DKIM-Schlüssel neu erzeugt', 'DKIM key regenerated'], 'regenerate-dkim.post': ['DKIM-Schlüssel neu erzeugt', 'DKIM key regenerated'], 'certificates.regenerate-dkim.post': ['DKIM-Schlüssel neu erzeugt', 'DKIM key regenerated'],
  'domains.make-primary.post': ['Primäre Domain gesetzt', 'Primary domain set'], 'make-primary.post': ['Primäre Domain gesetzt', 'Primary domain set'],
  'domains.toggle.patch': ['Domain ein- oder ausgeschaltet', 'Domain turned on or off'],
  'dkim-record.get': ['DKIM-Eintrag abgerufen', 'DKIM record viewed'], 'dns-check.get': ['DNS geprüft', 'DNS checked'],
  // mailboxes
  'mailbox.delegate.grant': ['Zugriff auf Postfach erteilt', 'Mailbox access granted'], 'mailboxes.delegates.post': ['Zugriff auf Postfach erteilt', 'Mailbox access granted'],
  'mailbox.delegate.revoke': ['Zugriff auf Postfach entzogen', 'Mailbox access revoked'], 'mailboxes.delegates.delete': ['Zugriff auf Postfach entzogen', 'Mailbox access revoked'],
  'shared-mailboxes.permissions.post': ['Zugriff auf freigegebenes Postfach erteilt', 'Shared mailbox access granted'],
  'shared-mailboxes.permissions.delete': ['Zugriff auf freigegebenes Postfach entzogen', 'Shared mailbox access revoked'],
  'mailbox.folder.permission.set': ['Ordnerberechtigung geändert', 'Folder permission changed'],
  'mailboxes.provision.post': ['Postfach-Ordner eingerichtet', 'Mailbox folders set up'], 'shared-mailboxes.provision.post': ['Postfach-Ordner eingerichtet', 'Mailbox folders set up'],
  'mailboxes.bulk-provision.post': ['Ordner mehrerer Postfächer eingerichtet', 'Folders of several mailboxes set up'],
  'mailboxes.recalculate-quota.post': ['Belegter Speicher neu berechnet', 'Used space recalculated'],
  'mailboxes.recalculate-all-quotas.post': ['Belegter Speicher aller Postfächer neu berechnet', 'Used space of all mailboxes recalculated'],
  'mailbox.recoverable.purge': ['Gelöschte Elemente endgültig entfernt', 'Deleted items removed for good'], 'mailboxes.recoverable.purge.post': ['Gelöschte Elemente endgültig entfernt', 'Deleted items removed for good'],
  'mailbox.recoverable.restore': ['Gelöschte Elemente wiederhergestellt', 'Deleted items restored'],
  'mailbox.foreign.open': ['Fremdes Postfach geöffnet', "Someone else's mailbox opened"],
  'mailbox.foreign.send_as': ['Als anderes Postfach gesendet', 'Sent as another mailbox'],
  'mailbox.foreign.send_on_behalf': ['Im Auftrag gesendet', 'Sent on behalf'],
  'mailbox.foreign.message.move': ['Nachrichten in fremdem Postfach verschoben', "Messages moved in someone else's mailbox"],
  'mailbox.foreign.message.delete': ['Nachrichten in fremdem Postfach gelöscht', "Messages deleted in someone else's mailbox"],
  'mailbox.foreign.folder.create': ['Ordner in fremdem Postfach angelegt', "Folder created in someone else's mailbox"],
  'mailbox.foreign.folder.update': ['Ordner in fremdem Postfach geändert', "Folder changed in someone else's mailbox"],
  'mailbox.foreign.folder.delete': ['Ordner in fremdem Postfach gelöscht', "Folder deleted in someone else's mailbox"],
  'mailbox.foreign.folder.empty': ['Ordner in fremdem Postfach geleert', "Folder emptied in someone else's mailbox"],
  'mailbox.owner.rule.create': ['Eigene Weiterleitungsregel angelegt', 'Own forwarding rule created'],
  'mailbox.owner.rule.update': ['Eigene Weiterleitungsregel geändert', 'Own forwarding rule changed'],
  'mailbox.owner.rule.delete': ['Eigene Weiterleitungsregel gelöscht', 'Own forwarding rule deleted'],
  'mailbox.owner.delete-permanent': ['Eigene Nachrichten endgültig gelöscht', 'Own messages deleted for good'],
  'mailbox.owner.purge': ['Eigene gelöschte Elemente endgültig entfernt', 'Own deleted items removed for good'],
  'calendar.share.create': ['Kalender freigegeben', 'Calendar shared'],
  'calendar.share.delete': ['Kalenderfreigabe entzogen', 'Calendar share revoked'],
  'calendar.share.self_remove': ['Kalenderfreigabe verlassen', 'Calendar share left'],
  'tasks.assign': ['Aufgabe zugewiesen', 'Task assigned'],
  'mobile.devices.status.patch': ['Status eines Mobilgeräts geändert', 'Status of a mobile device changed'],
  'mobile.devices.wipe.post': ['Fernlöschung eines Mobilgeräts ausgelöst', 'Remote wipe of a mobile device requested'],
  // mail flow, protection
  'transport-rules.reorder.post': ['Reihenfolge der Transportregeln geändert', 'Order of transport rules changed'],
  'transport-rules.toggle.patch': ['Transportregel ein- oder ausgeschaltet', 'Transport rule turned on or off'],
  'quarantine.delete': ['Nachrichten in der Quarantäne gelöscht', 'Quarantined messages deleted'],
  'security.attacks.delete': ['Einträge im Angriffsschutz gelöscht', 'Attack protection entries deleted'],
  'quarantine.release': ['Nachricht aus Quarantäne freigegeben', 'Message released from quarantine'], 'quarantine.release.post': ['Nachricht aus Quarantäne freigegeben', 'Message released from quarantine'],
  'mail.send.rate-limited': ['Senden begrenzt: zu viele Nachrichten', 'Sending limited: too many messages'],
  'security.ip.autoblock': ['IP-Adresse automatisch gesperrt', 'IP address blocked automatically'],
  'security.lock.release': ['Anmeldesperre aufgehoben', 'Sign-in lock released'], 'security.protection.locks.release.post': ['Anmeldesperre aufgehoben', 'Sign-in lock released'],
  'security.clamav.eicar-test.post': ['Virenschutz getestet', 'Virus protection tested'],
  'security.dnsbl.test.post': ['Sperrliste (DNSBL) getestet', 'Block list (DNSBL) tested'],
  'security.rspamd.learn.post': ['Spamfilter trainiert', 'Spam filter trained'],
  'security.sender-lists.import.post': ['Absenderliste importiert', 'Sender list imported'], 'security.sender-list.import': ['Absenderliste importiert', 'Sender list imported'],
  // backup
  'backups.post': ['Sicherung gestartet', 'Backup started'], 'jobs.post': ['Sicherung gestartet', 'Backup started'],
  'backup.full.trigger': ['Sicherung aller Postfächer gestartet', 'Backup of all mailboxes started'], 'backups.full.post': ['Sicherung aller Postfächer gestartet', 'Backup of all mailboxes started'], 'full.post': ['Sicherung aller Postfächer gestartet', 'Backup of all mailboxes started'],
  'backup.mailbox.trigger': ['Sicherung eines Postfachs gestartet', 'Backup of a mailbox started'], 'backups.mailbox.post': ['Sicherung eines Postfachs gestartet', 'Backup of a mailbox started'], 'mailbox.post': ['Sicherung eines Postfachs gestartet', 'Backup of a mailbox started'],
  'backup.restore': ['Wiederherstellung einer Sicherung gestartet', 'Restore of a backup started'], 'backups.restore.post': ['Wiederherstellung einer Sicherung gestartet', 'Restore of a backup started'],
  'backup.restore.items': ['Wiederherstellung einzelner Elemente gestartet', 'Restore of single items started'], 'backups.restore-items.post': ['Wiederherstellung einzelner Elemente gestartet', 'Restore of single items started'],
  'backup.download.items': ['Einzelne Elemente heruntergeladen', 'Single items downloaded'], 'backups.archives.download-items.post': ['Einzelne Elemente heruntergeladen', 'Single items downloaded'],
  'backup.archive.browse': ['Inhalt einer Sicherung angesehen', 'Content of a backup viewed'],
  'backup.archive.download': ['Sicherung heruntergeladen', 'Backup downloaded'], 'backups.archive.download.get': ['Sicherung heruntergeladen', 'Backup downloaded'], 'backup.job.download': ['Sicherung heruntergeladen', 'Backup downloaded'], 'backups.download.get': ['Sicherung heruntergeladen', 'Backup downloaded'],
  'backups.jobs.delete': ['Sicherung gelöscht oder ihr Eintrag verworfen', 'Backup deleted or its entry discarded'],
  'backup.job.discard': ['Eintrag einer Sicherung verworfen', 'Backup entry discarded'],
  'backup.expire': ['Abgelaufene Sicherungen gelöscht', 'Expired backups deleted'],
  'backup.pin': ['Sicherung vor dem Löschen geschützt', 'Backup protected from deletion'], 'backups.jobs.pin.put': ['Sicherung vor dem Löschen geschützt', 'Backup protected from deletion'],
  'backup.unpin': ['Löschschutz einer Sicherung aufgehoben', 'Backup protection lifted'], 'backups.jobs.pin.delete': ['Löschschutz einer Sicherung aufgehoben', 'Backup protection lifted'],
  'backup.mbox.import': ['Postfach-Datei eingespielt', 'Mailbox file imported'], 'backup.import': ['Sicherungsdatei eingespielt', 'Backup file imported'], 'backups.import.post': ['Einspielen einer Sicherungsdatei gestartet', 'Import of a backup file started'],
  'backup.import.start': ['Übernahme alter Sicherungen gestartet', 'Import of old backups started'], 'backups.store.import.post': ['Übernahme alter Sicherungen geprüft oder gestartet', 'Import of old backups checked or started'],
  'backup.import.stop': ['Übernahme alter Sicherungen angehalten', 'Import of old backups stopped'], 'backups.store.import.delete': ['Übernahme alter Sicherungen angehalten', 'Import of old backups stopped'],
  'backup.import.archive': ['Alte ZIP-Sicherung übernommen', 'Old ZIP backup imported'],
  'backup.schedule.recommended': ['Empfohlener Sicherungsplan eingerichtet', 'Recommended backup schedule set up'], 'backups.schedules.recommended.post': ['Empfohlener Sicherungsplan eingerichtet', 'Recommended backup schedule set up'],
  'backup.schedule.run_now': ['Sicherungsplan sofort ausgeführt', 'Backup schedule run now'], 'backups.schedules.run-now.post': ['Sicherungsplan sofort ausgeführt', 'Backup schedule run now'], 'backups.schedules.run.post': ['Sicherungsplan sofort ausgeführt', 'Backup schedule run now'], 'run.post': ['Sicherungsplan sofort ausgeführt', 'Backup schedule run now'],
  'backups.schedules.retention-preview.post': ['Aufbewahrung der Sicherungen vorab berechnet', 'Backup retention previewed'],
  'backup.copy-target.check': ['Externer Speicher für Sicherungen geprüft', 'External backup storage checked'], 'backups.settings.copy-target.check.post': ['Externer Speicher für Sicherungen geprüft', 'External backup storage checked'],
  'backup.storage.detect': ['Speicher für Sicherungen neu ermittelt', 'Backup storage detected again'], 'backups.settings.storage.detect.post': ['Speicher für Sicherungen neu ermittelt', 'Backup storage detected again'],
  'backup.store.moved.reset': ['Vermerkten Speicherwechsel aufgehoben', 'Recorded storage change cleared'], 'backups.settings.storage.moved.delete': ['Vermerkten Speicherwechsel aufgehoben', 'Recorded storage change cleared'],
  'backup.store.check': ['Sicherungsspeicher geprüft', 'Backup storage checked'], 'backups.store.check.post': ['Sicherungsspeicher geprüft', 'Backup storage checked'],
  'backup.store.gc': ['Aufräumlauf im Sicherungsspeicher', 'Clean-up run in the backup storage'], 'backups.store.gc.post': ['Aufräumen des Sicherungsspeichers geprüft oder gestartet', 'Clean-up of the backup storage checked or started'],
  'backup.store-move.start': ['Umzug der Sicherungen gestartet', 'Move of the backups started'], 'backups.settings.store-move.post': ['Umzug der Sicherungen gestartet', 'Move of the backups started'],
  'backup.store-move.cancel': ['Umzug der Sicherungen abgebrochen', 'Move of the backups cancelled'], 'backups.settings.store-move.delete': ['Umzug der Sicherungen abgebrochen', 'Move of the backups cancelled'],
  'backup.store-move.cleanup': ['Vorherigen Sicherungsspeicher geleert', 'Previous backup storage cleared'], 'backups.settings.store-move.cleanup.post': ['Vorherigen Sicherungsspeicher geleert', 'Previous backup storage cleared'],
  'backup.store-move.leave': ['Externen Speicher mit Sicherungen aufgegeben', 'External storage with backups given up'], 'backups.settings.store-move.leave.post': ['Externen Speicher mit Sicherungen aufgegeben', 'External storage with backups given up'],
  // retention
  'retention.run': ['Aufbewahrung ausgeführt', 'Retention run'], 'compliance.retention.run.post': ['Aufbewahrung ausgeführt', 'Retention run'],
  // the same code for the tag itself and for its link to a policy
  'compliance.retention.tags.post': ['Aufbewahrungs-Tag angelegt oder zugeordnet', 'Retention tag created or assigned'],
  'compliance.retention.tags.delete': ['Aufbewahrungs-Tag gelöscht oder Zuordnung entfernt', 'Retention tag deleted or assignment removed'],
  'retention.batch.delete': ['Nachrichten nach Aufbewahrungsregel gelöscht', 'Messages deleted by retention'],
  'retention.batch.move': ['Nachrichten nach Aufbewahrungsregel verschoben', 'Messages moved by retention'],
  'retention.batch.mark': ['Nachrichten nach Aufbewahrungsregel markiert', 'Messages marked by retention'],
  'compliance.retention.preview.post': ['Aufbewahrungsregel vorab berechnet', 'Retention policy previewed'],
  'compliance.retention.toggle.post': ['Aufbewahrungsregel ein- oder ausgeschaltet', 'Retention policy turned on or off'],
};

/** Tools of the AI interface (`mcp.tool.<name>`). */
const TOOLS: Record<string, Text> = {
  add_alias: ['Alias angelegt', 'alias created'], remove_alias: ['Alias gelöscht', 'alias deleted'], list_aliases: ['Aliasse gelesen', 'aliases read'],
  assign_retention_policy: ['Aufbewahrungsregel zugeordnet', 'retention policy assigned'], audit_log_search: ['Audit-Log durchsucht', 'audit log searched'],
  create_domain: ['Domain angelegt', 'domain created'], list_domains: ['Domains gelesen', 'domains read'], domain_dns_check: ['DNS geprüft', 'DNS checked'],
  create_mailbox: ['Postfach angelegt', 'mailbox created'], update_mailbox: ['Postfach geändert', 'mailbox changed'], get_mailbox: ['Postfach gelesen', 'mailbox read'], list_mailboxes: ['Postfächer gelesen', 'mailboxes read'],
  set_quota: ['Speicherplatz geändert', 'quota changed'], list_certificates: ['Zertifikate gelesen', 'certificates read'],
  message_trace_search: ['Nachrichten verfolgt', 'messages traced'], message_trace_detail: ['Nachricht verfolgt', 'message traced'],
  protocol_access: ['Protokollzugriff gelesen', 'protocol access read'], set_protocol_access: ['Protokollzugriff geändert', 'protocol access changed'],
  queue_status: ['Warteschlange gelesen', 'queue read'], server_status: ['Serverzustand gelesen', 'server status read'],
  sender_list_add: ['Absenderliste ergänzt', 'sender list entry added'], sender_list_remove: ['Absenderliste gekürzt', 'sender list entry removed'],
};

/** Own entry only: a code like `constructor.put` must not find the object's built-in members. */
const find = (table: Record<string, Text>, key: string): Text | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

/** What the action did, in words; an unknown code is returned as it is. */
export function auditActionLabel(action: string, lang: AuditLang): string {
  const i = lang === 'de' ? 0 : 1;
  // these routes carry a service name (or "*"), a queue id, an image slot or a permission in the path
  const code = action.replace(/^logs\.levels\..+\.(put|delete)$/, 'logs.levels.$1')
    .replace(/^queues\.jobs\..+\.(retry\.post|delete)$/, 'queues.jobs.$1')
    .replace(/^services\.listeners\.[^.]+\.((?:restore-defaults\.)?post)$/, 'services.listeners.$1')
    .replace(/^(branding\.assets|shared-mailboxes\.permissions)\.[^.]+\.(post|delete)$/, '$1.$2');
  const exact = find(EXACT, code);
  if (exact) return exact[i];
  if (code.startsWith('mcp.tool.')) {
    const tool = find(TOOLS, code.slice('mcp.tool.'.length));
    return tool ? `${lang === 'de' ? 'KI' : 'AI'}: ${tool[i]}` : action;
  }
  const dot = code.lastIndexOf('.');
  const thing = find(THINGS, code.slice(0, dot));
  const verb = find(VERBS, code.slice(dot + 1));
  return thing && verb ? `${thing[i]} ${verb[i]}` : action;
}

/** The codes among `actions` whose text contains the search text. */
export function actionsMatching(actions: readonly string[], text: string, lang: AuditLang): string[] {
  const needle = text.trim().toLowerCase();
  return needle ? actions.filter((a) => auditActionLabel(a, lang).toLowerCase().includes(needle)) : [];
}

const FIELDS: Record<string, Text> = {
  count: ['Anzahl', 'Count'], name: ['Name', 'Name'], tag: ['Aufbewahrungs-Tag', 'Retention tag'], folder: ['Ordner', 'Folder'],
  targetFolder: ['Zielordner', 'Target folder'], role: ['Rolle', 'Role'], owner: ['Besitzer', 'Owner'], grantee: ['Berechtigt', 'Granted to'],
  mailbox: ['Postfach', 'Mailbox'], storageBudgetBytes: ['Speicherplatz', 'Space'], quotaBytes: ['Speicherplatz', 'Quota'],
  retentionDays: ['Aufbewahrung in Tagen', 'Retention in days'], manualRetentionDays: ['Aufbewahrung in Tagen', 'Retention in days'],
  enabled: ['Eingeschaltet', 'Enabled'], active: ['Aktiv', 'Active'], domains: ['Domains', 'Domains'], messageIds: ['Nachrichten', 'Messages'],
  changedUsers: ['Betroffene Postfächer', 'Affected mailboxes'], users: ['Postfächer', 'Mailboxes'], source: ['Über', 'Via'], mode: ['Art', 'Mode'], reason: ['Grund', 'Reason'],
  permission: ['Berechtigung', 'Permission'], email: ['E-Mail', 'Email'], bytes: ['Bytes', 'Bytes'], deleted: ['Gelöscht', 'Deleted'],
  from: ['Vorher', 'Before'], to: ['Nachher', 'After'], on: ['Eingeschaltet für', 'Turned on for'], off: ['Ausgeschaltet für', 'Turned off for'],
};

/** Values of the switches (protocol access, webmail policies). */
const SWITCHES: Record<string, Text> = { on: ['ein', 'on'], off: ['aus', 'off'], inherit: ['übernommen', 'inherited'] };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function valueText(key: string, v: unknown, lang: AuditLang): string {
  if (v === null || v === undefined || v === '') return '–';
  if (typeof v === 'boolean') return v ? (lang === 'de' ? 'ja' : 'yes') : (lang === 'de' ? 'nein' : 'no');
  if (typeof v === 'number') {
    const locale = lang === 'de' ? 'de-DE' : 'en-GB';
    // no thousands separator: a number can be a port or a status code
    const n = (x: number): string => x.toLocaleString(locale, { maximumFractionDigits: 2, useGrouping: false });
    if (!/bytes$/i.test(key) || v < 1024 ** 2) return n(v);
    return v < 1024 ** 3 ? `${n(v / 1024 ** 2)} MB` : `${n(v / 1024 ** 3)} GB`;
  }
  if (typeof v === 'string') return find(SWITCHES, v)?.[lang === 'de' ? 0 : 1] ?? v;
  if (Array.isArray(v)) return v.length ? v.map((x) => valueText(key, x, lang)).join(', ') : '–';
  const { name, id, ...rest } = v as Record<string, unknown>;
  return typeof name === 'string' && typeof id === 'string' && Object.keys(rest).length === 0 ? `${name} (${id})` : JSON.stringify(v);
}

/**
 * `changes` of an entry as lines "field: value" or "field: old → new". It knows `{before:{…}, after:{…}}`,
 * `{field: {before, after}}` and `{field: {from, to}}`, also one level down (`switches: {mapi: {before, after}}`).
 * Nothing is left out: what it does not know is shown as JSON.
 */
export function changeLines(changes: unknown, lang: AuditLang): Array<{ label: string; value: string }> {
  if (!isObject(changes)) return [];
  const out: Array<{ label: string; value: string }> = [];
  const label = (key: string): string => find(FIELDS, key)?.[lang === 'de' ? 0 : 1] ?? key;
  const pair = (key: string, a: unknown, b: unknown): void => { out.push({ label: label(key), value: `${valueText(key, a, lang)} → ${valueText(key, b, lang)}` }); };
  const only = (v: Record<string, unknown>, a: string, b: string): boolean => Object.keys(v).length === 2 && a in v && b in v;
  const add = (key: string, v: unknown, depth: number): void => {
    if (isObject(v)) {
      if (only(v, 'before', 'after')) return pair(key, v['before'], v['after']);
      if (only(v, 'from', 'to')) return pair(key, v['from'], v['to']);
      if (depth === 0 && Object.values(v).some(isObject)) { for (const [k, x] of Object.entries(v)) add(k, x, 1); return; }
    }
    out.push({ label: label(key), value: valueText(key, v, lang) });
  };
  const { before, after, ...rest } = changes;
  if (isObject(before) && isObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) pair(key, before[key], after[key]);
  } else {
    if ('before' in changes) add('before', before, 0);
    if ('after' in changes) add('after', after, 0);
  }
  for (const [k, v] of Object.entries(rest)) {
    // a lone `from` is the sender of a message, not an old value
    if (k === 'from' && !('to' in rest)) out.push({ label: lang === 'de' ? 'Absender' : 'Sender', value: valueText(k, v, lang) });
    else add(k, v, 0);
  }
  return out;
}
