import { describe, expect, it } from 'vitest'
import { personalDataIn, recordDataIn, withoutPersonalData } from './memory-guard'

describe('personal data', () => {
  it.each([
    ['Reach her at jane.doe@example.test for access', 'email'],
    ['Call 06 12 34 56 78 before nine', 'phone'],
    ['Their switchboard is +44 20 7946 0958', 'phone'],
    ['Pays from FR76 3000 6000 0112 3456 7890 189', 'iban'],
    ['Deliveries go to 12 rue des Lilas', 'address'],
    ['The office is at 221 Baker Street', 'address'],
    ['Ships from 75011 Paris', 'address'],
  ])('finds it in %j', (text, kind) => {
    expect(personalDataIn(text)).toBe(kind)
  })

  it.each([
    'Their staging deploy takes 12 minutes',
    'Supavisor caps the pool at 15 connections',
    'Released on 2026-12-15 after the migration',
    'Prefers short French summaries over long English ones',
  ])('leaves an ordinary working fact alone: %j', (text) => {
    expect(personalDataIn(text)).toBeNull()
  })

  it('takes contacts out of an episode rather than keeping them', () => {
    expect(withoutPersonalData('asked jane@example.test, then +33 6 12 34 56 78')).toBe('asked [contact removed], then [contact removed]')
  })
})

describe("another system's record data", () => {
  it.each([
    ['The quote came to 12 000 € HT', 'amount'],
    ['They agreed to $40k for phase two', 'amount'],
    ['The invoice is overdue since March', 'billing'],
    ['Le devis a été signé le 3 mars', 'billing'],
    ['The tender closes on 15 January', 'deadline'],
    ["La date limite de l'appel d'offres est le 12 janvier", 'deadline'],
    ['This lead is at the negotiation stage', 'stage'],
    ['Maël presides the company', 'presides'],
    ['The members are Cal and Maël', 'members'],
  ])('finds it in %j', (text, kind) => {
    expect(recordDataIn(text)).toBe(kind)
  })

  it.each([
    'Their API rate-limits at 10 requests a second; batch the exports',
    'They want every deliverable reviewed by their CTO before release',
    'Aims for a budget cap of 5 000 € a month',
    'The invoice export needs the legacy CSV format, see Affaires',
  ])('keeps what was learned working with the record: %j', (text) => {
    expect(recordDataIn(text)).toBeNull()
  })
})
