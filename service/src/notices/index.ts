export { NOTICE_KINDS, NOTICE_KIND_DEFS, isNoticeKind, isSafetyKind, kindDef } from './kinds';
export type { NoticeClass, NoticeGroup, NoticeKind, NoticeKindDef } from './kinds';
export { decideNotice } from './decide';
export type { DecideInput, Decision, ExistingNotice, NoticeAction, NoticeAudit, NoticeReason, NoticeRequest } from './decide';
export { renderTemplate, templateFieldReferences, templateFor } from '../mail/templates';
export type { RenderedMail } from '../mail/templates';
