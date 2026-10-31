import { Order } from '../types';
import { getTodayDateStr, isOrderFinalDelivered } from './timeUtils';

export function getNextOrderNumber(orders: Order[], defaultStart = 1): number {
  if (!orders || orders.length === 0) return defaultStart;
  let maxNum = 0;
  for (const o of orders) {
    const num = Number(o.order_number || o.order_id);
    if (!isNaN(num) && num > maxNum) {
      maxNum = num;
    }
  }
  return maxNum > 0 ? maxNum + 1 : defaultStart;
}

export function getDeliveredByDisplayName(order: Partial<Order>): string {
  if (order.delivered_by_name) return order.delivered_by_name;
  if (order.delivered_by) return order.delivered_by;
  if (order.delivery_partner) return order.delivery_partner;
  if (order.rider_delivered) return 'Rider';
  return order.status === 'delivered' ? 'Delivered' : 'Unassigned';
}

export function isOrderForToday(order: Partial<Order>, todayStr: string = getTodayDateStr()): boolean {
  const dateToCheck = (order.delivery_date || order.order_date || '').trim();
  return dateToCheck === todayStr;
}

export function normalizeDateToYMD(dateStr?: string): string {
  const raw = String(dateStr || '').trim();
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const dmy = raw.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return raw;
}

export function isOrderMissed(order: Partial<Order>, todayStr: string = getTodayDateStr()): boolean {
  if (!order) return false;
  // Exclude orders already marked as delivered/picked up or cancelled
  if (
    order.status === 'delivered' ||
    order.status === 'cancelled' ||
    Boolean(order.rider_delivered) ||
    isOrderFinalDelivered(order as Order)
  ) {
    return false;
  }
  if (order.status === 'missed') {
    return true;
  }
  const delivDate = normalizeDateToYMD(order.delivery_date || order.order_date);
  return Boolean(delivDate && delivDate < todayStr);
}

export function isPaymentPending(order: Partial<Order>): boolean {
  if (!order || order.status !== 'delivered') return false;
  if (!isOrderFinalDelivered(order as Order)) return false;

  const pType = String(order.payment_type || 'due').toLowerCase().trim();
  const isPaidFull =
    pType === 'full' ||
    pType === 'full_paid' ||
    pType === 'paid' ||
    pType === 'cash' ||
    pType === 'upi' ||
    pType === 'online';
  if (isPaidFull) return false;

  const totalVal = Number(order.total_amount) || 0;
  const advanceVal = pType === 'due' ? 0 : (Number(order.advance_amount) || 0);
  const computedDue = pType === 'due' ? totalVal : Math.max(0, totalVal - advanceVal);
  const due = Number(order.remaining_balance ?? order.due_amount ?? computedDue);
  return due > 0 || pType === 'due' || pType === 'part';
}


