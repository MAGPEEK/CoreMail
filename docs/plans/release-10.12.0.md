# Plan 10.12.0 (MINOR)

Agreed with the user on 2026-12-18. Follows 10.11.1 (FastTransfer copy, RTF bodies, fixes).

1. **Acknowledge "Last errors" (BCP dashboard).** Today the widget shows the 10 newest ERROR/WARN system log entries of the last 30 days, with no way to acknowledge them.
   - Additive schema: `SystemLog.acknowledgedAt DateTime?`, `SystemLog.acknowledgedById String?`.
   - Admin API: acknowledge one entry / all shown entries (servers area scope decision in docs/rbac.md, audit action `logs.acknowledge`).
   - Dashboard hides acknowledged entries; the system log page shows them marked as acknowledged (who, when).
2. **Shared calendars over MAPI**: calendars shared with the user and calendars of shared/delegated mailboxes.
3. **Free/busy of colleagues over MAPI** (plan P6; needs a decision on the transport, no new public endpoint without review).
4. **Deleted appointments into Deleted Items** instead of a hard delete (recoverable).
5. **BCP clarity pass (UX/design).** Keep the existing structure (sidebar groups, pages); goal: views and settings never feel overloaded, yet everything stays where it belongs. Findings and proposals: canvas "BCP: Übersicht und Klarheit in allen Ansichten" (https://claude.ai/artifact/44kWikw4qBV9jyXjMenJ9q). Dashboard grid fixes already went into 10.11.1.
