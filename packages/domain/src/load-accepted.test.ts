import { describe, expect, it } from 'vitest';
import { loadAcceptedCarrierLines, loadAcceptedSubject, loadAcceptedText, type LoadAcceptedNotice } from './load-accepted.js';

const notice: LoadAcceptedNotice = {
  jobId: 'job-1',
  recipientEmail: 'owner@acme.test',
  shipperCompanyName: 'Acme',
  origin: { town: 'Preston', postcode: 'PR1 2AB' },
  destination: { town: 'Blackpool', postcode: 'FY1 1AA' },
  pickupBy: '2026-12-04',
  deliverBy: '2026-12-05',
  priceGbpPence: 55000,
  carrierCompanyName: 'Waters Haulage',
  contactName: 'Chris Waters',
  contactPhone: '07700 900123',
  contactEmail: 'chris@waters.test',
  driverName: 'Sam Driver',
};

describe('the load accepted email', () => {
  it('says who accepted which load', () => {
    expect(loadAcceptedSubject(notice)).toBe('Your load Preston → Blackpool has been accepted by Waters Haulage');
  });

  it('gives the carrier’s details and the load, and that payment is between them', () => {
    const text = loadAcceptedText(notice);
    expect(text).toContain('Carrier: Waters Haulage');
    expect(text).toContain('Phone: 07700 900123');
    expect(text).toContain('Email: chris@waters.test');
    expect(text).toContain('Driver: Sam Driver');
    expect(text).toContain('From: Preston, PR1 2AB');
    expect(text).toContain('Agreed price: £550.00');
    expect(text).toMatch(/No payment is taken through MyBackHaul/);
  });

  it('leaves out what the carrier has not filled in', () => {
    const lines = loadAcceptedCarrierLines({ ...notice, contactName: undefined, contactPhone: '', contactEmail: undefined, driverName: undefined } as never);
    expect(lines).toEqual([['Carrier', 'Waters Haulage']]);
  });
});
