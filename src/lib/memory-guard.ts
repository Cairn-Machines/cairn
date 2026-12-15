/**
 * What a memory may not hold, pure (0.27.0).
 *
 * Croft is one shared workspace: every user and every agent reads every row
 * (047), and it stores plain text so it can index it. So two kinds of words
 * are refused rather than kept, and the refusal says where they belong:
 *
 * - personal data (e-mail addresses, phone numbers, IBANs, postal addresses)
 *   on anything about a person, an organisation or a lead, and on the anchors
 *   themselves;
 * - another system's records, when a memory is about one (a cos:// or
 *   quarry:// reference): an amount, a quote's or an invoice's state or date,
 *   a tender's deadline, a lead's stage, who presides, the member list. Those
 *   stay where they are kept and are read there each time; a memory keeps
 *   what was learned working with the record, and points to it.
 *
 * A deterministic backstop, ported from Cairn OS (src/speak/memory/scope.ts
 * and client-facts.ts) and read in English and French. A paraphrase can pass
 * it; the skill's rule and the writer's own checks are the first line.
 */

export type PersonalData = 'email' | 'phone' | 'iban' | 'address'
export type RecordData = 'amount' | 'billing' | 'deadline' | 'stage' | 'presides' | 'members'

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[\p{L}]{2,}/u
// A French number (06 12 34 56 78) or an international one (+33 6 12 34 56 78, +44 20 7946 0958, 0033…).
const PHONE = /(?:(?:\+|\b00)\d{1,3}[\s.-]?(?:\(0\)[\s.-]?)?\d(?:[\s.-]?\d){6,12}|\b0[1-9](?:[\s.-]?\d{2}){4})\b/u
const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/
// A street said as one: a number, a street word, a name. French, English.
const STREET = /\b\d{1,4}\s?(?:bis|ter)?,?\s+(?:rue|avenue|av\.|boulevard|bd|chemin|allee|impasse|place|quai|route|cours|square|street|st\.|road|rd\.|lane|drive|way)\s+\p{L}/u
// The English order: the number, the name, then the street word.
const STREET_EN = /\b\d{1,4}\s+[\p{L}'-]+(?:\s[\p{L}'-]+)?\s+(?:street|st|road|rd|lane|ln|avenue|ave|drive|dr|way|close|court)\b/u
// A French postcode with its town, or a UK postcode.
const POSTCODE = /\b(?:\d{5}\s+[A-Z][\p{L}'-]{2,}|[A-Z]{1,2}\d[A-Z\d]?\s\d[A-Z]{2})\b/u

/** The first kind of personal data the text carries, or null. */
export const personalDataIn = (text: string): PersonalData | null => {
  if (EMAIL.test(text)) return 'email'
  const compact = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
  if (IBAN.test(text)) return 'iban'
  if (PHONE.test(compact)) return 'phone'
  if (STREET.test(fold(text)) || STREET_EN.test(fold(text)) || POSTCODE.test(text)) return 'address'
  return null
}

const PERSONAL_WHAT: Record<PersonalData, string> = {
  email: 'an e-mail address',
  phone: 'a phone number',
  iban: 'a bank account number',
  address: 'a postal address',
}

export const personalDataRefusal = (found: PersonalData, where: string): string =>
  `This memory is about ${where} and carries ${PERSONAL_WHAT[found]}. Croft is read by every user and agent here, so ` +
  'personal data stays in the system that holds the record. Keep what was learned, without the contact details, ' +
  'and point to the record with --about <uri>.'

// A figure with its currency, either side: 12 000 €, 3,5 k€, 1 200 euros, EUR 400, $40k, £1,200, 40 000 € HT.
const MONEY = /(?:\d[\d\s.,\u202f\u00a0]*\s?(?:k|m)?\s?(?:€|eur\b|euros?\b|usd\b|gbp\b|dollars?\b|pounds?\b))|(?:[€$£]\s?\d)|(?:\d[\d\s.,\u202f\u00a0]*\s?(?:ht|ttc)\b)/u
// An intention or a limit is the team's own thinking, kept: "aims for 200k", "no more than 500 a day".
const INTENT = /\b(?:aims?|target|goal|cap|ceiling|at most|no more than|maximum|budget limit|vise|objectif|plafond|pas plus de|au plus|au maximum|seuil)\b/u
const BILLING_DOC = /\b(?:invoices?|quotes?|quotations?|estimates?|credit notes?|deposits?|purchase orders?|factures?|devis|avoirs?|acomptes?|bons? de commande)\b/u
const BILLING_STATE = /\b(?:paid|unpaid|settled|sent|signed|accepted|refused|rejected|overdue|late|outstanding|issued|cancelled|draft|payee?s?|impayee?s?|reglee?s?|envoyee?s?|signee?s?|acceptee?s?|refusee?s?|en retard|echue?s?|emise?s?|annulee?s?|soldee?s?|encaissee?s?|brouillon)\b/u
const TENDER = /\b(?:tenders?|rfps?|rfqs?|bids?|call for tenders|public procurement|appels? d.offres?|marches? publics?|consultation|dce)\b/u
const DUE = /\b(?:deadline|due|closes?|closing|submit by|submission|before|no later than|until|date limite|remises? des (?:offres|plis|candidatures)|avant le|au plus tard|echeance|se clot|clos le|cloture|a rendre|a remettre|a deposer|jusqu.au)\b/u
const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre'
const DATE = new RegExp(`\\b(?:\\d{1,2}(?:st|nd|rd|th|er)?\\s+(?:${MONTHS})|(?:${MONTHS})\\s+\\d{1,2}|\\d{1,2}[/.-]\\d{1,2}(?:[/.-]\\d{2,4})?|\\d{4}-\\d{2}-\\d{2})\\b`, 'u')
const LEAD = /\b(?:leads?|prospects?|deals?|opportunit(?:y|ies)|pipeline|piste|affaire)\b/u
const STAGE = /\b(?:stage|qualified|unqualified|won|lost|negotiation|proposal sent|closed won|closed lost|etape|qualifiee?|gagnee?|perdue?|en negociation)\b/u
const PRESIDES = /\b(?:presides|is (?:the )?(?:president|chair(?:man|woman|person)?|ceo|managing director) of (?:the company|cairn)|preside|est (?:le |la )?president(?:e)?\b)/u
const MEMBERS = /\b(?:(?:the )?members are|(?:the )?partners are|shareholders are|members\s*:|associes\s*:|les (?:membres|associes) sont)\b/u
const POINTER = /\b(?:see|voir)\s+(?:the\s+)?(?:affaires|registre|registry|quarry|cairn os|cos:\/\/|quarry:\/\/)/u

/** What another system owns that this text copies, or null. Applied only to memories about a record. */
export const recordDataIn = (text: string): RecordData | null => {
  const words = fold(text)
  if (MONEY.test(words) && !INTENT.test(words)) return 'amount'
  if (TENDER.test(words) && DATE.test(words) && DUE.test(words)) return 'deadline'
  if (BILLING_DOC.test(words) && (DATE.test(words) || (BILLING_STATE.test(words) && !POINTER.test(words)))) return 'billing'
  if (LEAD.test(words) && STAGE.test(words) && !POINTER.test(words)) return 'stage'
  if (PRESIDES.test(words)) return 'presides'
  if (MEMBERS.test(words)) return 'members'
  return null
}

const RECORD_WHAT: Record<RecordData, string> = {
  amount: 'an amount',
  billing: "a quote's or an invoice's state or date",
  deadline: "a tender's deadline",
  stage: "a lead's stage",
  presides: 'who presides the company',
  members: 'the member list',
}

export const recordDataRefusal = (found: RecordData, owner: string): string =>
  `This memory copies ${RECORD_WHAT[found]}, which ${owner} holds and is read there each time. ` +
  'Keep what was learned working with it (why, how, what to watch for) and point to the record in words.'

/** Episodes are written by the dream from session text: contact details are taken out, never kept. */
export const withoutPersonalData = (text: string): string =>
  text
    .replace(new RegExp(EMAIL.source, 'gu'), '[contact removed]')
    .replace(new RegExp(IBAN.source, 'g'), '[account removed]')
    .replace(new RegExp(PHONE.source, 'gu'), '[contact removed]')
