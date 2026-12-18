// 10.13: mail-flow log schema — log viewer category filter (pre-queue rejections)
// and the new message-trace fields (header From, correlation id, outbound TLS)
export const mailFlowLogDe = {
  mfl_category:          'Kategorie',
  mfl_category_all:      'Alle Kategorien',
  mfl_category_reject:   'Vor Annahme abgewiesen (SMTP)',
  mfl_category_mailflow: 'Nachrichtenfluss',
  mfl_header_from:       'Absender (Kopfzeile)',
  mfl_trace_id:          'Verfolgungs-ID',
  mfl_tls:               'Verschlüsselung beim Versand',
};

export const mailFlowLogEn: Record<keyof typeof mailFlowLogDe, string> = {
  mfl_category:          'Category',
  mfl_category_all:      'All categories',
  mfl_category_reject:   'Refused before acceptance (SMTP)',
  mfl_category_mailflow: 'Mail flow',
  mfl_header_from:       'Sender (header)',
  mfl_trace_id:          'Trace ID',
  mfl_tls:               'Encryption on delivery',
};
