import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { formatCurrency } from '../../utils/currency';
import { calculateSettlement } from '../../utils/settlement';

function escapeCSV(val: any): string {
  if (val === null || val === undefined) return '""';
  const str = String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

export const GET: APIRoute = async ({ request, url }) => {
  try {
    const db = (env as any).DB;
    if (!db) {
      return new Response('Database connection failed', { status: 500 });
    }

    const id = url.searchParams.get('id');
    if (!id) {
      return new Response('Missing trip ID parameter', { status: 400 });
    }

    const includePhotos = url.searchParams.get('photos') !== '0';
    const includeExpenses = url.searchParams.get('expenses') !== '0';

    const trip = await db.prepare('SELECT * FROM trips WHERE id = ?').bind(id).first();
    if (!trip) {
      return new Response('Trip not found', { status: 404 });
    }

    const baseCurrency = trip.base_currency || 'VND';

    const { results: members } = await db.prepare(
      'SELECT * FROM trip_members WHERE trip_id = ? ORDER BY id ASC'
    ).bind(id).all();
    const memberNames = (members || []).map((m: any) => m.name);

    const { results: timelineItems } = await db.prepare(
      'SELECT * FROM timeline_items WHERE trip_id = ? ORDER BY day_number ASC, time_mark ASC'
    ).bind(id).all();

    const { results: expenses } = await db.prepare(
      `SELECT e.*, t.title AS timeline_item_title
       FROM expenses e
       LEFT JOIN timeline_items t ON e.timeline_item_id = t.id
       WHERE e.trip_id = ?
       ORDER BY e.expense_date ASC, e.id ASC`
    ).bind(id).all();

    const { results: resources } = await db.prepare(
      'SELECT * FROM trip_resources WHERE trip_id = ? ORDER BY created_at ASC, id ASC'
    ).bind(id).all();

    const settlementSummary = calculateSettlement(memberNames, expenses || [], baseCurrency);

    const requestUrl = new URL(request.url);
    const origin = requestUrl.origin;

    // Helper to calculate exact date string for day N
    const formatDateForDay = (dayNum: number) => {
      if (!trip.start_date) return '';
      const parts = String(trip.start_date).split('-').map(Number);
      if (parts.length !== 3 || parts.some(isNaN)) return '';
      const [y, m, d] = parts;
      const dateObj = new Date(y, m - 1, d);
      dateObj.setDate(dateObj.getDate() + (dayNum - 1));
      const yyyy = dateObj.getFullYear();
      const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
      const dd = String(dateObj.getDate()).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}`;
    };

    const lines: string[] = [];

    // SECTION 1: TRIP OVERVIEW
    lines.push('# TRIP OVERVIEW');
    const overviewHeaders = ['Trip Name', 'Base Currency', 'Start Date', 'End Date'];
    if (includeExpenses) overviewHeaders.push('Target Budget');
    overviewHeaders.push('Participants', 'Total Events');
    if (includeExpenses) overviewHeaders.push(`Total Expenses (${baseCurrency})`);
    overviewHeaders.push('Total Resources');
    lines.push(overviewHeaders.map(escapeCSV).join(','));

    const totalExpensesSum = (expenses || []).reduce((acc: number, curr: any) => acc + (curr.base_amount ?? curr.amount ?? 0), 0);
    const overviewValues: any[] = [trip.name, baseCurrency, trip.start_date, trip.end_date];
    if (includeExpenses) {
      overviewValues.push(trip.target_budget ? formatCurrency(trip.target_budget, baseCurrency) : 'None');
    }
    overviewValues.push(memberNames.join('; ') || 'None', (timelineItems || []).length);
    if (includeExpenses) {
      overviewValues.push(formatCurrency(totalExpensesSum, baseCurrency));
    }
    overviewValues.push((resources || []).length);
    lines.push(overviewValues.map(escapeCSV).join(','));
    lines.push('');

    // SECTION 2: TIMELINE ITEMS
    lines.push('# ITINERARY & TIMELINE');
    const timelineHeaders = ['No.', 'Day Number', 'Date', 'Time Mark', 'Event Title', 'Google Maps URL', 'Description'];
    if (includePhotos) timelineHeaders.push('Photo URL');
    lines.push(timelineHeaders.map(escapeCSV).join(','));
    let eventIdx = 1;
    for (const item of (timelineItems || [])) {
      const photoUrl = item.image_key ? `${origin}/api/images/${item.image_key}` : '';
      const row: any[] = [
        eventIdx++,
        item.day_number,
        formatDateForDay(item.day_number),
        item.time_mark || '',
        item.title || '',
        item.maps_url || '',
        item.description || ''
      ];
      if (includePhotos) row.push(photoUrl);
      lines.push(row.map(escapeCSV).join(','));
    }
    lines.push('');

    // SECTION 3: EXPENSES
    if (includeExpenses) {
      lines.push('# EXPENSES');
      const expenseHeaders = ['No.', 'Date', 'Description', 'Original Amount', 'Currency', `Converted Amount (${baseCurrency})`, 'Paid By', 'Split Between', 'Linked Timeline Event'];
      if (includePhotos) expenseHeaders.push('Receipt Photo URL');
      lines.push(expenseHeaders.map(escapeCSV).join(','));
      let expenseIdx = 1;
      for (const exp of (expenses || [])) {
        const expCurrency = exp.currency || baseCurrency;
        const receiptUrl = exp.image_key ? `${origin}/api/images/${exp.image_key}` : '';
        let splitDesc = 'All participants';
        if (exp.split_among) {
          try {
            const parsed = JSON.parse(exp.split_among);
            if (Array.isArray(parsed)) {
              if (parsed.length === 0) {
                splitDesc = 'No one (Paid for team / Not split)';
              } else {
                splitDesc = parsed.join('; ');
              }
            } else if (parsed && typeof parsed === 'object') {
              const entries = Object.entries(parsed).filter(([, v]) => Number(v) > 0);
              if (entries.length === 0) {
                splitDesc = 'No one (Paid for team / Not split)';
              } else {
                splitDesc = entries
                  .map(([name, amt]) => `${name}: ${formatCurrency(Number(amt), expCurrency)}`)
                  .join('; ');
              }
            }
          } catch (e) {}
        }
        const row: any[] = [
          expenseIdx++,
          exp.expense_date || '',
          exp.description || '',
          formatCurrency(exp.amount || 0, expCurrency),
          expCurrency,
          formatCurrency(exp.base_amount ?? exp.amount ?? 0, baseCurrency),
          exp.paid_by || 'Unassigned',
          splitDesc,
          exp.timeline_item_title || ''
        ];
        if (includePhotos) row.push(receiptUrl);
        lines.push(row.map(escapeCSV).join(','));
      }
      lines.push('');

      // SECTION 4: BILL SPLITTING & SETTLEMENT PLAN
      if (memberNames.length > 0) {
        lines.push('# BILL SPLITTING & SETTLEMENT PLAN');
        lines.push(['Total Attributed Expenses', formatCurrency(settlementSummary.totalAmount, baseCurrency), 'Average Per Person', formatCurrency(settlementSummary.averagePerPerson, baseCurrency)].map(escapeCSV).join(','));
        lines.push('');
        lines.push(['Member Name', `Total Paid (${baseCurrency})`, `Share Owed (${baseCurrency})`, `Net Balance (${baseCurrency})`, 'Status'].map(escapeCSV).join(','));
        for (const b of settlementSummary.balances) {
          const status = b.net > 0 ? 'To receive' : b.net < 0 ? 'To pay' : 'Settled';
          lines.push([
            b.name,
            formatCurrency(b.paid, baseCurrency),
            formatCurrency(b.share, baseCurrency),
            formatCurrency(b.net, baseCurrency),
            status
          ].map(escapeCSV).join(','));
        }
        lines.push('');
        lines.push(['Debtor (Pays)', 'Creditor (Receives)', `Transfer Amount (${baseCurrency})`].map(escapeCSV).join(','));
        if (settlementSummary.transfers.length === 0) {
          lines.push(['All balances are settled up', '', ''].map(escapeCSV).join(','));
        } else {
          for (const t of settlementSummary.transfers) {
            lines.push([
              t.from,
              t.to,
              formatCurrency(t.amount, baseCurrency)
            ].map(escapeCSV).join(','));
          }
        }
        lines.push('');
      }
    }

    // SECTION 5: RESOURCES HUB
    lines.push('# RESOURCES HUB');
    lines.push(['No.', 'Type', 'Title', 'URL / Link', 'Notes', 'Created At'].map(escapeCSV).join(','));
    let resourceIdx = 1;
    for (const res of (resources || [])) {
      lines.push([
        resourceIdx++,
        res.type || '',
        res.title || '',
        res.url || '',
        res.notes || '',
        res.created_at || ''
      ].map(escapeCSV).join(','));
    }

    // Include UTF-8 BOM prefix for Excel compatibility
    const csvContent = '\uFEFF' + lines.join('\r\n');

    const safeName = (trip.name || 'trip')
      .replace(/[^a-zA-Z0-9_\-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '') || 'trip';
    const filename = `${safeName}_export.csv`;

    return new Response(csvContent, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  } catch (err: any) {
    console.error('[GET /api/export] Error:', err?.message ?? err);
    return new Response(JSON.stringify({ error: err?.message ?? 'Export failed' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};
