import { Order } from '../types';
import { formatTo12Hour, getDeliveryTimeInfo, getExpectedTimestamp } from './timeUtils';
import { getDeliveredByDisplayName } from './orderLogic';

export function exportToCSV(orders: Order[], filename = 'broomies_orders.csv') {
  const headers = [
    'Order #',
    'Outlet',
    'Order Date',
    'Order Time',
    'Delivery Date',
    'Expected Delivery Time',
    'Actual Delivery Time',
    'Customer Name',
    'Mobile',
    'Address',
    'Item Type',
    'Name on Cake',
    'Cake Color',
    'Icing Type',
    'Cake Type',
    'Cake Tier',
    'Qty',
    'Type',
    'Total (₹)',
    'Advance (₹)',
    'Remaining Balance (₹)',
    'Payment Status',
    'Adv Bill No.',
    'Final Bill No.',
    'Order Status',
    'Cake Design Certify',
    'Satisfaction Note',
    'Delivery Partner',
    'Delivered By',
    'Payment Changed By',
    'Payment Changed At'
  ];

  const rows = orders.map((o) => {
    const timeInfo = getDeliveryTimeInfo(o);
    
        const advBill = o.advance_bill_number || (o as any).adv_bill_number || (o as any).adv_bill || (o as any).advance_bill || '';
    const finalBill = o.final_bill_number || (o as any).final_bill_no || (o as any).final_bill || (o as any).bill_number || (o as any).bill_no || (o as any).bill || '';
    const deliveredByDisplay = getDeliveredByDisplayName(o);

    return [
      o.order_number,
      `"${o.outlet}"`,
      `"${o.order_date}"`,
      `"${formatTo12Hour(o.order_time) || ''}"`,
      `"${o.delivery_date || ''}"`,
      `"${timeInfo.expectedFormatted}"`,
      `"${timeInfo.actualFormatted}"`,
      `"${o.customer_name}"`,
      `"${o.mobile_number}"`,
      `"${(o.address || 'N/A').replace(/"/g, '""')}"`,
      `"${o.item_type.replace(/"/g, '""')}"`,
      `"${(o.name_on_cake || '').replace(/"/g, '""')}"`,
      `"${(o.cake_color || '').replace(/"/g, '""')}"`,
      `"${(o.icing_type || '').replace(/"/g, '""')}"`,
      `"${o.cake_type || 'Normal'}"`,
      `"${o.cake_tier || '1'}"`,
      o.quantity,
      o.delivery_type,
      (o.total_amount || 0).toFixed(2),
      (o.advance_amount || 0).toFixed(2),
      (o.remaining_balance || 0).toFixed(2),
      o.payment_type,
      `"${advBill || 'N/A'}"`,
      `"${finalBill || 'N/A'}"`,
      o.status,
      `"${o.customer_satisfaction === 'satisfied' ? 'Yes' : o.customer_satisfaction === 'changes_requested' ? 'No' : ''}"`,
      `"${(o.customer_satisfaction_note || '').replace(/"/g, '""')}"`,
      `"${o.delivery_partner || 'Unassigned'}"`,
      `"${deliveredByDisplay}"`,
      `"${o.payment_changed_by || 'System'}"`,
      `"${o.payment_changed_at ? formatTo12Hour(o.payment_changed_at) : ''}"`
    ];
  });

  const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function getPrintableCakeImageUrl(o: Order): string {
  const itemRaw = String(o.item_image_url || '').trim();
  const delivRaw = String(o.delivery_photo_url || '').trim();
  const raw = (itemRaw && !itemRaw.startsWith('[') ? itemRaw : '') ||
    (delivRaw && !delivRaw.startsWith('[') ? delivRaw : '');
  if (!raw) return '';
  if (raw.startsWith('/') && typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${raw}`;
  }
  return raw;
}

function getPrintableCertScreenshotUrl(o: Order): string {
  const raw = String(o.customer_satisfaction_screenshot || '').trim();
  if (!raw || raw.startsWith('[')) return '';
  if (raw.startsWith('/') && typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${raw}`;
  }
  return raw;
}

function escapeHtmlAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function waitForImagesAndPrint(doc: Document | null | undefined, win: Window | null | undefined, onAfterPrint?: () => void) {
  if (!win) return;
  const triggerPrint = () => {
    try {
      win.focus();
      win.print();
    } catch (e) {
      console.error('Print error:', e);
    } finally {
      if (onAfterPrint) setTimeout(onAfterPrint, 2000);
    }
  };

  if (!doc) {
    setTimeout(triggerPrint, 350);
    return;
  }

  const imgs = Array.from(doc.images || []).filter((img) => !img.complete);
  if (imgs.length === 0) {
    setTimeout(triggerPrint, 180);
    return;
  }

  let finished = false;
  const finishOnce = () => {
    if (finished) return;
    finished = true;
    setTimeout(triggerPrint, 150);
  };

  let remaining = imgs.length;
  const onSettle = () => {
    remaining -= 1;
    if (remaining <= 0) finishOnce();
  };

  imgs.forEach((img) => {
    img.addEventListener('load', onSettle, { once: true });
    img.addEventListener('error', onSettle, { once: true });
  });

  // Safety timeout so huge reports with slow external images never hang
  setTimeout(finishOnce, 3000);
}

export function printPDFReport(orders: Order[], title = 'Broomies Bakery - Master Order Summary Report') {
  const totalRevenue = orders.reduce((sum, o) => sum + (o.total_amount || 0), 0);
  const totalPaid = orders.reduce((sum, o) => sum + (o.advance_amount || 0), 0);
  const totalPending = orders.reduce((sum, o) => sum + (o.remaining_balance || 0), 0);

  const rowsHtml = orders
    .map(
      (o) => {
        const timeInfo = getDeliveryTimeInfo(o);
        const statusColor =
          o.status === 'delivered'
            ? '#16a34a'
            : o.status === 'out_for_delivery'
            ? '#d97706'
            : o.status === 'processing'
            ? '#9333ea'
            : o.status === 'on_hold'
            ? '#2563eb'
            : o.status === 'cancelled'
            ? '#dc2626'
            : '#475569';

        let diffHtml = '';
        if (o.status === 'delivered' && o.actual_delivery_time) {
          const expectedMs = getExpectedTimestamp(o);
          const actualMs = new Date(o.actual_delivery_time).getTime();
          if (expectedMs > 0 && !isNaN(actualMs)) {
            const diffMins = Math.round((actualMs - expectedMs) / 60000);
            if (diffMins > 0) {
              const netDiffMins = diffMins - 60;
              if (netDiffMins > 0) {
                diffHtml = `<div style="font-size: 10px; color: #dc2626; font-weight: bold; margin-top: 4px;">Diff: +${netDiffMins}m (Late, 60m buffer)</div>`;
              } else {
                diffHtml = `<div style="font-size: 10px; color: #16a34a; font-weight: bold; margin-top: 4px;">Diff: On Time (Within 60m buffer)</div>`;
              }
            } else if (diffMins < 0) {
              diffHtml = `<div style="font-size: 10px; color: #16a34a; font-weight: bold; margin-top: 4px;">Diff: ${Math.abs(diffMins)}m (Early)</div>`;
            } else {
              diffHtml = `<div style="font-size: 10px; color: #0284c7; font-weight: bold; margin-top: 4px;">Diff: On Time</div>`;
            }
          }
        }
        
        let displayStatus = o.status.toUpperCase();
        if (o.status === 'delivered' && String(o.delivery_type || '').toLowerCase().trim() === 'pickup') {
          displayStatus = 'PICKED UP';
        }

        const advBill = o.advance_bill_number || (o as any).adv_bill_number || (o as any).adv_bill || (o as any).advance_bill || '';
        const finalBill = o.final_bill_number || (o as any).final_bill_no || (o as any).final_bill || (o as any).bill_number || (o as any).bill_no || (o as any).bill || '';

        let billCellHtml = '';
        if (advBill && finalBill) {
          billCellHtml = `
            <div style="font-size: 10px; color: #d97706;">Adv Bill: <strong>${advBill}</strong></div>
            <div style="font-size: 10px; color: #16a34a;">Final Bill: <strong>${finalBill}</strong></div>
          `;
        } else if (finalBill) {
          billCellHtml = `<div style="font-size: 11px; color: #16a34a; font-weight: bold;">${finalBill}</div>`;
        } else if (advBill) {
          billCellHtml = `<div style="font-size: 11px; color: #d97706; font-weight: bold;">Adv: ${advBill}</div>`;
        } else {
          billCellHtml = `<span style="color: #94a3b8; font-size: 10px;">—</span>`;
        }

        const cakeImgUrl = getPrintableCakeImageUrl(o);
        const cakeImgCellHtml = cakeImgUrl
          ? `<img src="${escapeHtmlAttr(cakeImgUrl)}" alt="Cake #${o.order_number}" class="cake-thumb" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='inline';" /><span style="display:none; color:#94a3b8; font-size:9px;">No Image</span>`
          : `<span style="color: #94a3b8; font-size: 9px;">No Image</span>`;
        const certImgUrl = getPrintableCertScreenshotUrl(o);

        return `
    <tr>
      <td style="font-weight: bold; color: #0f172a;">#${o.order_number}</td>
      <td><strong>${o.outlet}</strong></td>
      <td>
        <strong>${o.customer_name}</strong><br/>
        <span style="color: #2563eb; font-weight: 600;">📞 ${o.mobile_number}</span><br/>
        <small style="color: #64748b;">📍 ${o.address || 'Pickup/N/A'}</small>
      </td>
      <td style="text-align: center; vertical-align: middle;">
        ${cakeImgCellHtml}
      </td>
      <td style="text-align: center; vertical-align: middle;">
        ${o.customer_satisfaction === 'satisfied'
          ? `<span style="font-weight: 700; font-size: 9px; color: #15803d; background: #dcfce7; border: 1px solid #86efac; padding: 2px 6px; border-radius: 4px; display: inline-block;">Yes</span>${certImgUrl ? `<div style="margin-top:4px;"><img src="${escapeHtmlAttr(certImgUrl)}" alt="Certified" style="width:34px;height:34px;object-fit:cover;border-radius:4px;border:1px solid #86efac;" onerror="this.style.display='none'" /></div>` : ''}`
          : o.customer_satisfaction === 'changes_requested'
          ? `<span style="font-weight: 700; font-size: 9px; color: #b91c1c; background: #fee2e2; border: 1px solid #fca5a5; padding: 2px 6px; border-radius: 4px; display: inline-block;">No</span>${o.customer_satisfaction_note ? `<div style="font-size: 9px; color: #78350f; margin-top: 3px;">${escapeHtmlAttr(o.customer_satisfaction_note)}</div>` : ''}`
          : `<span style="color: #94a3b8; font-size: 9px;">—</span>`}
      </td>
      <td>
        <strong>${o.item_type}</strong> (x${o.quantity})<br/>
        <span style="font-size: 9px; text-transform: uppercase; padding: 2px 4px; background: #e2e8f0; border-radius: 3px; font-weight: bold;">
          ${o.delivery_type}
        </span>
      </td>
      <td>
        ${(o.name_on_cake || o.cake_color || o.icing_type || o.cake_type || o.cake_tier) ? `
          <div style="font-weight: 700; color: #be185d; font-size: 10px; line-height: 1.3; background: #fdf2f8; border: 1px solid #fbcfe8; padding: 4px 6px; border-radius: 4px;">
            ${o.name_on_cake ? `🎂 <strong>"${o.name_on_cake}"</strong><br/>` : ''}
            ${o.cake_color ? `<span style="color: #475569; font-size: 9px;">Color: ${o.cake_color}</span><br/>` : ''}
            ${o.icing_type ? `<span style="color: #475569; font-size: 9px;">Icing: ${o.icing_type}</span><br/>` : ''}
            <span style="color: #7c3aed; font-size: 9px;">Type: ${o.cake_type || 'Normal'} | Tier: ${o.cake_tier || '1'}</span>
          </div>
        ` : `<span style="color: #94a3b8; font-size: 10px;">—</span>`}
      </td>
      <td>
        <span style="font-size: 10px; color: #475569;">Ord: ${o.order_date || ''} ${formatTo12Hour(o.order_time) || ''}</span><br/>
        <span style="font-size: 10px; color: #0284c7; font-weight: 600;">Del: ${o.delivery_date || ''}</span>
      </td>
      <td>
        <div style="font-size: 10px;">Exp: <strong>${timeInfo.expectedFormatted}</strong></div>
        <div style="font-size: 10px; color: #16a34a; font-weight: bold;">Act: ${timeInfo.actualFormatted}</div>
        ${diffHtml}
      </td>
      <td>
        <div>Total: <strong>₹${(o.total_amount || 0).toFixed(2)}</strong></div>
        <div style="color: #16a34a; font-size: 10px;">Paid: ₹${(o.advance_amount || 0).toFixed(2)}</div>
        <div style="color: #dc2626; font-size: 10px;">Due: ₹${(o.remaining_balance || 0).toFixed(2)}</div>
      </td>
      <td>
        <span style="font-weight: 700; font-size: 9px; color: ${statusColor}; text-transform: uppercase; padding: 2px 4px; border: 1px solid ${statusColor}; border-radius: 3px;">
          ${displayStatus}
        </span>
        <div style="font-size: 10px; color: #475569; margin-top: 3px;">Pay: ${o.payment_type.toUpperCase()}</div>
      </td>
      <td>
        <div style="font-weight: 700; color: #0f172a; font-size: 11px;">
          ${getDeliveredByDisplayName(o)}
        </div>
      </td>
      <td>
        ${o.remarks ? `<div style="font-size: 9px; color: #64748b; line-height: 1.2;">${o.remarks}</div>` : ''}
        ${o.late_reason ? `<div style="font-size: 9px; color: #dc2626; font-weight: bold; line-height: 1.2; margin-top: ${o.remarks ? '4px' : '0'};">Delay: ${o.late_reason}</div>` : ''}
        ${!o.remarks && !o.late_reason ? `<span style="color: #94a3b8; font-size: 9px;">—</span>` : ''}
      </td>
      <td>
        ${billCellHtml}
      </td>
    </tr>
  `;
      }
    )
    .join('');

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <title>${title}</title>
        <style>
          @page {
            size: landscape;
            margin: 8mm;
          }
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #0f172a; padding: 10px; margin: 0; }
          .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #e11d48; padding-bottom: 10px; margin-bottom: 12px; }
          .brand { font-size: 20px; font-weight: 800; color: #e11d48; letter-spacing: -0.5px; }
          .meta { font-size: 11px; color: #475569; text-align: right; }
          .summary { display: flex; gap: 15px; margin-bottom: 15px; background: #f8fafc; padding: 10px 15px; border-radius: 8px; border: 1px solid #e2e8f0; }
          .stat { flex: 1; }
          .stat-label { font-size: 10px; color: #64748b; text-transform: uppercase; font-weight: 700; }
          .stat-value { font-size: 16px; font-weight: 800; margin-top: 2px; color: #0f172a; }
          table { width: 100%; border-collapse: collapse; font-size: 11px; text-align: left; }
          th { background: #0f172a; color: white; padding: 8px 6px; font-weight: 700; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; border: 1px solid #1e293b; }
          td { padding: 6px; border: 1px solid #cbd5e1; vertical-align: top; }
          tr:nth-child(even) { background-color: #f8fafc; }
          .cake-thumb { width: 54px; height: 54px; object-fit: cover; border-radius: 6px; border: 1px solid #cbd5e1; display: block; margin: 0 auto; background: #f8fafc; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          @media print {
            body { padding: 0; }
            .no-print { display: none; }
            tr { break-inside: avoid; }
          }
        </style>
      </head>
      <body>
        <div class="header">
          <div>
            <div class="brand">BROOMIES BAKERY</div>
            <div style="font-size: 13px; color: #334155; font-weight: 600;">${title}</div>
          </div>
          <div class="meta">
            Generated: ${new Date().toLocaleString()}<br/>
            Total Orders Count: ${orders.length}
          </div>
        </div>

        <div class="summary">
          <div class="stat">
            <div class="stat-label">Total Orders</div>
            <div class="stat-value">${orders.length}</div>
          </div>
          <div class="stat">
            <div class="stat-label">Total Order Value</div>
            <div class="stat-value">₹${(totalRevenue || 0).toFixed(2)}</div>
          </div>
          <div class="stat">
            <div class="stat-label">Total Advance Received</div>
            <div class="stat-value" style="color: #16a34a;">₹${(totalPaid || 0).toFixed(2)}</div>
          </div>
          <div class="stat">
            <div class="stat-label">Total Balance Due</div>
            <div class="stat-value" style="color: #dc2626;">₹${(totalPending || 0).toFixed(2)}</div>
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th style="width: 5%;">Order #</th>
              <th style="width: 6%;">Outlet</th>
              <th style="width: 12%;">Customer & Address</th>
              <th style="width: 7%; text-align: center;">Cake Image</th>
              <th style="width: 7%; text-align: center;">Cake Design Certify</th>
              <th style="width: 9%;">Item Details</th>
              <th style="width: 11%;">Name / Icing on Cake</th>
              <th style="width: 8%;">Dates</th>
              <th style="width: 10%;">Time Tracking</th>
              <th style="width: 8%;">Payment (₹)</th>
              <th style="width: 7%;">Status</th>
              <th style="width: 6%;">Delivered By</th>
              <th style="width: 6%;">Remarks</th>
              <th style="width: 5%;">Bill No(s)</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>

        <div style="margin-top: 20px; text-align: center; font-size: 11px; color: #64748b;" class="no-print">
          PDF report formatted in landscape layout with cake images and all order fields.
        </div>
        <div style="text-align: center; margin-top: 10px;" class="no-print">
          <button onclick="window.print()" style="background: #e11d48; color: white; border: none; padding: 10px 24px; font-size: 14px; border-radius: 8px; cursor: pointer; font-weight: 700;">🖨️ Print / Save Full PDF Report</button>
        </div>
      </body>
    </html>
  `;

  const printWindow = window.open('', '_blank');
  if (printWindow) {
    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();
    waitForImagesAndPrint(printWindow.document, printWindow);
    return;
  }

  // Fallback if popup blocked
  const iframe = document.createElement('iframe');
  iframe.style.position = 'absolute';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '100%';
  iframe.style.height = '1000px';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document || iframe.contentDocument;
  if (!doc) return;

  doc.open();
  doc.write(html);
  doc.close();

  waitForImagesAndPrint(doc, iframe.contentWindow, () => {
    if (document.body.contains(iframe)) {
      document.body.removeChild(iframe);
    }
  });
}
