// The email a shipper gets when a carrier accepts one of its loads: who has
// it and how to reach them. Sent by the drain (never in the accepting
// request), to the shipper company's owner, like the invoice.

import { formatGbp } from './money.js';

export interface LoadAcceptedNotice {
  jobId: string;
  recipientEmail: string;
  shipperCompanyName: string;
  origin: { town: string; postcode: string };
  destination: { town: string; postcode: string };
  pickupBy?: string; // YYYY-MM-DD
  deliverBy?: string;
  priceGbpPence: number;
  carrierCompanyName: string;
  // The carrier's contact, from its owner's profile; any may be missing.
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  driverName?: string; // who accepted it
}

export function loadAcceptedSubject(n: LoadAcceptedNotice): string {
  return `Your load ${n.origin.town} → ${n.destination.town} has been accepted by ${n.carrierCompanyName}`;
}

// The carrier's details, as label/value pairs, in the order shown.
export function loadAcceptedCarrierLines(n: LoadAcceptedNotice): [string, string][] {
  const lines: [string, string][] = [['Carrier', n.carrierCompanyName]];
  if (n.contactName) lines.push(['Contact', n.contactName]);
  if (n.contactPhone) lines.push(['Phone', n.contactPhone]);
  if (n.contactEmail) lines.push(['Email', n.contactEmail]);
  if (n.driverName) lines.push(['Driver', n.driverName]);
  return lines;
}

// The load, as label/value pairs.
export function loadAcceptedLoadLines(n: LoadAcceptedNotice): [string, string][] {
  const lines: [string, string][] = [
    ['From', `${n.origin.town}, ${n.origin.postcode}`],
    ['To', `${n.destination.town}, ${n.destination.postcode}`],
  ];
  if (n.pickupBy) lines.push(['Collect by', n.pickupBy]);
  if (n.deliverBy) lines.push(['Deliver by', n.deliverBy]);
  lines.push(['Agreed price', formatGbp(n.priceGbpPence)]);
  return lines;
}

export function loadAcceptedText(n: LoadAcceptedNotice): string {
  const block = (lines: [string, string][]) => lines.map(([k, v]) => `${k}: ${v}`).join('\n');
  return [
    `Good news: ${n.carrierCompanyName} has accepted your load on MyBackHaul.`,
    '',
    'The carrier',
    block(loadAcceptedCarrierLines(n)),
    '',
    'The load',
    block(loadAcceptedLoadLines(n)),
    '',
    'You can follow it under All Loads in MyBackHaul. No payment is taken through MyBackHaul: settle the agreed price with the carrier directly.',
  ].join('\n');
}
