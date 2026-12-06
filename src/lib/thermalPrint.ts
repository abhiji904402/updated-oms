import QRCode from 'qrcode';
import { Order } from '../types';
import { formatTo12Hour } from './timeUtils';

const MERCHANT_UPI_ID = 'rollingpinbakes.96223044@hdfcbank';
const MERCHANT_PAYEE_NAME = 'Rolling Pin Bakes';

function getOrderPendingAmount(o: Order): number {
  const pType = String(o.payment_type || '').toLowerCase().trim();
  const totalVal = Math.max(0, Number(o.total_amount) || 0);
  const advanceVal = Math.max(0, Number(o.advance_amount) || 0);
  const isPaidFull = pType === 'paid' || pType === 'full' || pType === 'paid_full';
  if (isPaidFull) return 0;

  if (typeof o.remaining_balance === 'number' && !Number.isNaN(o.remaining_balance)) {
    if (pType === 'due' && o.remaining_balance <= 0 && totalVal > 0 && advanceVal <= 0) {
      return Number(totalVal.toFixed(2));
    }
    return Number(Math.max(0, o.remaining_balance).toFixed(2));
  }

  return Number(Math.max(0, totalVal - advanceVal).toFixed(2));
}

function buildUpiPaymentUri(amount: number, orderNumber?: number | string): string {
  const am = amount.toFixed(2);
  const cleanOrderRef = String(orderNumber ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 20);
  const note = cleanOrderRef ? `Order ${cleanOrderRef} Broomies` : 'Broomies Bakery Order';
  return `upi://pay?pa=${MERCHANT_UPI_ID}&pn=${encodeURIComponent(MERCHANT_PAYEE_NAME)}&am=${am}&cu=INR&tn=${encodeURIComponent(note)}`;
}

function renderThermalQrSvg(payload: string): string {
  try {
    const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
    const size = qr.modules.size;
    const margin = 3;
    const total = size + margin * 2;
    let pathData = '';

    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        if (qr.modules.get(row, col)) {
          const x = col + margin;
          const y = row + margin;
          pathData += `M${x},${y}h1v1h-1z`;
        }
      }
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="156" height="156" shape-rendering="crispEdges" class="upi-qr-svg" role="img" aria-label="UPI Payment QR"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${pathData}" fill="#000000"/></svg>`;
  } catch (err) {
    console.error('Failed to generate UPI QR code:', err);
    return '';
  }
}

export function printThermalReceipts(orders: Order[]) {
  if (!orders || orders.length === 0) return;

  const receiptHtml = orders
    .map(
      (o, index) => {
        const orderDateStr = new Date(o.order_date).toLocaleDateString('en-GB');
        const orderTimeStr = formatTo12Hour(o.order_time || o.order_date);
        const delivDateStr = o.delivery_date
          ? new Date(o.delivery_date).toLocaleDateString('en-GB')
          : orderDateStr;
        const delivTimeStr = formatTo12Hour(o.delivery_time_expected || o.order_time);

        const imageUrl = (o.item_image_url || o.delivery_photo_url || '').trim();
        const hasValidImage = imageUrl.length > 5 && imageUrl !== '[image]' && !imageUrl.includes('photo-1578985545062-69928b1d9587');

        const pendingAmount = getOrderPendingAmount(o);
        const pendingFormatted = Number.isInteger(pendingAmount)
          ? pendingAmount.toLocaleString('en-IN')
          : pendingAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const upiQrSvg = pendingAmount > 0 ? renderThermalQrSvg(buildUpiPaymentUri(pendingAmount, o.order_number)) : '';

        const isLast = index === orders.length - 1;

        return `
    <div class="receipt" style="${!isLast ? 'page-break-after: always;' : 'page-break-after: avoid;'}">
      <div class="center header-title">BROOMIES BAKERY</div>
      <div class="center sub-title">Fresh Baked Handcrafted Delights</div>
      <div class="divider">================================</div>
      
      <!-- TOP KEY DETAILS: ORDER DATE, DELIVERY DATE, DELIVERY TIME -->
      <div class="top-details-box">
        <div class="flex-between font-extra-large">
          <span class="bold">ORDER #:</span>
          <span class="bold">#${o.order_number}</span>
        </div>
        <div class="flex-between font-large">
          <span class="bold">ORDER DATE:</span>
          <span class="bold">${orderDateStr} (${orderTimeStr})</span>
        </div>
        <div class="flex-between font-large highlight-row">
          <span class="bold">DELIVERY DATE:</span>
          <span class="bold">${delivDateStr}</span>
        </div>
        <div class="flex-between font-large highlight-row">
          <span class="bold">DELIVERY TIME:</span>
          <span class="bold">${delivTimeStr}</span>
        </div>
        <div class="flex-between">
          <span class="bold">OUTLET:</span>
          <span class="bold uppercase">${o.outlet}</span>
        </div>
        <div class="flex-between">
          <span class="bold">TYPE:</span>
          <span class="bold uppercase">[${o.delivery_type === 'delivery' ? 'HOME DELIVERY' : 'STORE PICKUP'}]</span>
        </div>
      </div>

      <div class="divider">--------------------------------</div>
      
      <div class="bold font-medium uppercase">CUSTOMER DETAILS:</div>
      <div class="bold">${o.customer_name}</div>
      <div class="bold">Ph: ${o.mobile_number}</div>
      ${o.address ? `<div class="bold" style="font-size: 11px;">Add: ${o.address}</div>` : ''}

      <div class="divider">--------------------------------</div>

      <div class="bold font-medium uppercase">ORDER ITEMS:</div>
      <div class="flex-between item-row">
        <span class="bold font-large">${o.item_type}</span>
        <span class="bold font-large">Qty: ${o.quantity}</span>
      </div>

      ${(o.name_on_cake || o.cake_color || o.icing_type || o.cake_type || o.cake_tier) ? `
      <!-- CAKE SPECS FOR KITCHEN & DECORATORS -->
      <div style="margin: 4px 0; padding: 5px; border: 2px solid #000; text-align: center; background-color: #f2f2f2;">
        ${o.name_on_cake ? `<div class="bold" style="font-size: 10px; text-transform: uppercase;">*** NAME ON CAKE ***</div><div class="bold font-extra-large" style="margin-top: 1px; font-size: 15px;">"${o.name_on_cake}"</div>` : ''}
        <div style="font-size: 10.5px; margin-top: 2px; font-weight: 900;">
          ${o.cake_color ? `Color: ${o.cake_color}` : ''}
          ${o.cake_color && o.icing_type ? ' | ' : ''}
          ${o.icing_type ? `Icing: ${o.icing_type}` : ''}
        </div>
        <div style="font-size: 10.5px; margin-top: 1px; font-weight: 900; text-transform: uppercase;">
          Type: ${o.cake_type || 'Normal'} | Tier: ${o.cake_tier || '1'}
        </div>
      </div>
      ` : ''}

      ${hasValidImage ? `
      <!-- CAKE PHOTO SECTION -->
      <div class="photo-container">
        <div class="bold center photo-title">[ CAKE PHOTO ]</div>
        <div class="center photo-wrapper">
          <img src="${imageUrl}" class="cake-photo" alt="Cake Photo" />
        </div>
      </div>
      ` : ''}

      ${o.remarks ? `
        <div class="notes-box">
          <strong style="font-size:11px;">Remarks:</strong> <span style="font-weight:bold;">${o.remarks}</span>
        </div>
      ` : ''}

      <div class="divider">--------------------------------</div>

      <div class="flex-between font-extra-large">
        <span class="bold">TOTAL:</span>
        <span class="bold">₹${(o.total_amount || 0).toLocaleString()}</span>
      </div>
      <div class="flex-between font-medium">
        <span class="bold">Advance Paid:</span>
        <span class="bold">₹${(o.advance_amount || 0).toLocaleString()}</span>
      </div>
      <div class="flex-between font-large">
        <span class="bold">Remaining Due:</span>
        <span class="bold" style="color:#000; text-decoration: ${pendingAmount > 0 ? 'underline' : 'none'};">₹${pendingFormatted}</span>
      </div>
      <div class="flex-between font-medium">
        <span class="bold">Payment Mode:</span>
        <span class="bold uppercase">${o.payment_type}</span>
      </div>

      ${(() => {
        const adv = o.advance_bill_number || (o as any).adv_bill_number || (o as any).adv_bill || (o as any).advance_bill || '';
        const fin = o.final_bill_number || (o as any).final_bill_no || (o as any).final_bill || (o as any).bill_number || (o as any).bill_no || (o as any).bill || '';
        const billStr = [adv, fin].filter(Boolean).join(' / ');
        return billStr ? `
          <div class="flex-between font-medium" style="margin-top: 2px;">
            <span class="bold">Bill No(s):</span>
            <span class="bold">${billStr}</span>
          </div>
        ` : '';
      })()}

      ${o.otp ? `
        <div class="center otp-box">
          DELIVERY OTP: <strong>${o.otp}</strong>
        </div>
      ` : ''}

      ${pendingAmount > 0 && upiQrSvg ? `
        <div class="upi-qr-box">
          <div class="upi-qr-heading">SCAN &amp; PAY PENDING AMOUNT</div>
          <div class="upi-qr-amount">₹${pendingFormatted}</div>
          <div class="upi-qr-wrap">${upiQrSvg}</div>
          <div class="upi-qr-apps">GPay • PhonePe • Paytm • BHIM • Any UPI App</div>
          <div class="upi-qr-vpa">UPI: ${MERCHANT_UPI_ID}</div>
        </div>
      ` : `
        <div class="center paid-full-box">
          ✓ PAID IN FULL — NO BALANCE DUE
        </div>
      `}

      <div class="divider">================================</div>
      <div class="center footer-text bold">Thank you for choosing Broomies!</div>
      <div class="center footer-text bold">www.broomiesbakery.com</div>
      <div class="cut-line"> - - - - - CUT HERE - - - - - </div>
    </div>
  `;
      }
    )
    .join('');

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <title>Thermal Print Receipts - Broomies OMS</title>
        <style>
          @page {
            size: 80mm auto;
            margin: 0;
          }
          body {
            font-family: Arial, Helvetica, sans-serif, 'Courier New';
            width: 80mm;
            margin: 0 auto;
            padding: 2mm;
            color: #000;
            background: #fff;
            font-size: 12px;
            font-weight: 700;
            line-height: 1.2;
            -webkit-print-color-adjust: exact;
          }
          .receipt {
            margin-bottom: 10px;
            page-break-inside: avoid;
          }
          .center { text-align: center; }
          .bold { font-weight: 900 !important; color: #000 !important; }
          .uppercase { text-transform: uppercase; }
          .header-title { font-size: 17px; font-weight: 900; letter-spacing: 0.5px; }
          .sub-title { font-size: 10px; font-weight: 800; margin-bottom: 3px; }
          .divider { text-align: center; font-weight: 900; margin: 3px 0; overflow: hidden; white-space: nowrap; font-size: 13px; }
          .flex-between { display: flex; justify-content: space-between; margin: 2px 0; }
          .top-details-box { border: 2px solid #000; padding: 5px; margin: 3px 0; border-radius: 4px; background: #fff; }
          .highlight-row { background: #eee; padding: 2px 4px; border-radius: 2px; }
          .font-medium { font-size: 11px; }
          .font-large { font-size: 13px; }
          .font-extra-large { font-size: 15px; font-weight: 900; }
          .item-row { margin: 4px 0; }
          .photo-container { margin: 4px 0; text-align: center; }
          .photo-title { font-size: 11px; font-weight: 900; margin-bottom: 2px; }
          .photo-wrapper { text-align: center; }
          .cake-photo { max-width: 100%; width: 170px; max-height: 110px; object-fit: cover; border: 2px solid #000; border-radius: 4px; display: block; margin: 0 auto; }
          .notes-box { font-style: italic; border: 1.5px dashed #000; padding: 4px; margin: 3px 0; font-size: 11px; }
          .otp-box { margin: 4px 0; padding: 4px; background: #eee; font-size: 13px; border: 2px solid #000; font-weight: 900; }
          .upi-qr-box { margin: 6px 0; padding: 6px 4px; border: 2px solid #000; border-radius: 4px; text-align: center; background: #fff; page-break-inside: avoid; }
          .upi-qr-heading { font-size: 11px; font-weight: 900; letter-spacing: 0.4px; text-transform: uppercase; }
          .upi-qr-amount { font-size: 16px; font-weight: 900; margin: 2px 0 3px 0; }
          .upi-qr-wrap { display: flex; justify-content: center; align-items: center; margin: 2px auto; background: #fff; }
          .upi-qr-svg { width: 156px; height: 156px; display: block; margin: 0 auto; }
          .upi-qr-apps { font-size: 9.5px; font-weight: 800; margin-top: 3px; }
          .upi-qr-vpa { font-size: 9px; font-weight: 900; margin-top: 1px; word-break: break-all; }
          .paid-full-box { margin: 5px 0; padding: 4px; border: 1.5px solid #000; font-size: 11px; font-weight: 900; letter-spacing: 0.3px; }
          .footer-text { font-size: 10px; margin-top: 1px; font-weight: 800; }
          .cut-line { font-size: 9px; text-align: center; margin-top: 8px; margin-bottom: 8px; color: #000; font-weight: 900; }
          @media print {
            .no-print { display: none; }
          }
        </style>
      </head>
      <body>
        ${receiptHtml}
      </body>
    </html>
  `;

  // Try opening a popup window first
  const printWindow = window.open('', '_blank', 'width=450,height=700');
  if (printWindow) {
    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();

    const doPrint = () => {
      try {
        printWindow.focus();
        printWindow.print();
      } catch (e) {
        console.error('Window print error:', e);
      }
    };

    setTimeout(doPrint, 300);
    return;
  }

  // Fallback to off-screen iframe if popups are blocked or disabled
  const iframe = document.createElement('iframe');
  iframe.style.position = 'absolute';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';
  iframe.style.width = '80mm';
  iframe.style.height = '1000px';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document || iframe.contentDocument;
  if (!doc) {
    alert('Unable to initialize printing.');
    return;
  }

  doc.open();
  doc.write(html);
  doc.close();

  const triggerDirectPrint = () => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } catch (e) {
      console.error('Direct thermal print error:', e);
    } finally {
      setTimeout(() => {
        if (document.body.contains(iframe)) {
          document.body.removeChild(iframe);
        }
      }, 2000);
    }
  };

  setTimeout(triggerDirectPrint, 300);
}
