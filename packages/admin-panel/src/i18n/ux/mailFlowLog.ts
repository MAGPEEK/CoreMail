// 10.13: mail-flow log schema — the new message-trace fields (header From, correlation id, outbound TLS)
export const mailFlowLogDe = {
  mfl_header_from:       'Absender (Kopfzeile)',
  mfl_trace_id:          'Verfolgungs-ID',
  mfl_tls:               'Verschlüsselung beim Versand',
};

export const mailFlowLogEn: Record<keyof typeof mailFlowLogDe, string> = {
  mfl_header_from:       'Sender (header)',
  mfl_trace_id:          'Trace ID',
  mfl_tls:               'Encryption on delivery',
};
