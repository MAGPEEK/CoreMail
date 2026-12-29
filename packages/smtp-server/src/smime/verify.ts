/** S/MIME check of a delivered message — shared with the api-gateway, which repeats it for older rows: @coremail/storage smime/verify.ts. */
export { verifyIncomingSmime, SMIME_VERDICT_VERSION, type SmimeVerdict } from '@coremail/storage';
