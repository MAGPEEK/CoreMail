/**
 * @coremail/auth-ldap — LDAP / Active Directory login and directory sync (v6.1).
 *
 * Web/API login:   registerAuthenticator(ldapAuthenticator())        (@coremail/storage/auth)
 * Mail protocols:  registerLdapMailVerifier()  (= registerExternalPasswordVerifier('ldap', ldapMailPasswordVerifier))
 *                  → resolves `{ userId }` on success, `false` otherwise
 * Sync:            runLdapSyncLocked(domainId, lock?, { force? }) / startLdapSyncScheduler()
 *                  setLdapSyncBlockedNotifier() — admin notice for a run over the deactivation limit
 */
export {
  authenticateLdap, ldapAuthDecision, ldapAuthenticator, verifyLdapMailPassword, LDAP_EXTERNAL_ID_PREFIX, legacyOidcBinding,
  ldapMailPasswordVerifier, registerLdapMailVerifier,
  type LdapAuthDecision, type LdapAuthReason,
} from './authenticate.js';
export {
  syncLdapUsers, runLdapSyncLocked, startLdapSyncScheduler, dueLdapSyncs, LdapSyncBusyError,
  setLdapSyncBlockedNotifier, MAX_DEACTIVATION_SHARE,
  type LdapSyncResult, type LdapSyncOptions, type LdapSyncBlockedNotice, type LdapSyncBlockedNotifier, type SyncLock,
} from './sync.js';
export { testLdapConnection, type LdapTestResult } from './connection-test.js';
export {
  encryptBindPassword, readBindPassword, migrateLdapBindPasswords, LdapBindPasswordDecryptError,
  type LdapBindPasswordMigrationResult,
} from './bind-password.js';
export { escapeLdapFilterValue, buildUserFilter, buildLoginFilter, buildSyncFilter } from './filter.js';
export {
  setLdapClientFactory, toLdapSettings, transportSecurityError, sameBindTarget,
  type LdapClientLike, type LdapEntry, type LdapSettings, type LdapConfigRow, type LdapSearchOptions,
} from './client.js';
