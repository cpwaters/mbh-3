import { loadAcceptedCarrierLines, loadAcceptedLoadLines, type LoadAcceptedNotice } from '@mbh/domain';

function escape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function rows(lines: [string, string][]): string {
  return lines
    .map(
      ([k, v]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;white-space:nowrap">${escape(k)}</td><td style="padding:4px 0;color:#111827;font-weight:600">${escape(v)}</td></tr>`
    )
    .join('');
}

// The HTML body of the "your load has been accepted" email. Plain tables and
// inline styles: email clients ignore most else.
export function loadAcceptedHtml(n: LoadAcceptedNotice): string {
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f9fafb;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111827">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;padding:24px">
<p style="margin:0 0 16px;font-size:16px">Good news: <strong>${escape(n.carrierCompanyName)}</strong> has accepted your load on MyBackHaul.</p>
<h2 style="margin:16px 0 8px;font-size:15px">The carrier</h2>
<table style="border-collapse:collapse">${rows(loadAcceptedCarrierLines(n))}</table>
<h2 style="margin:16px 0 8px;font-size:15px">The load</h2>
<table style="border-collapse:collapse">${rows(loadAcceptedLoadLines(n))}</table>
<p style="margin:20px 0 0;color:#4b5563">You can follow it under All Loads in MyBackHaul. No payment is taken through MyBackHaul: settle the agreed price with the carrier directly.</p>
</div>
</body></html>`;
}
