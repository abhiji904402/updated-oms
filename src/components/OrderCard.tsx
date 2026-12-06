import React, { useState, useEffect } from 'react';
import { Order, OrderStatus, PaymentType } from '../types';
import {
  Phone,
  MapPin,
  Clock,
  Eye,
  Edit2,
  Printer,
  MessageCircle,
  Truck,
  Copy,
  Check,
  Cake,
  AlertTriangle,
  Layers,
  X,
  ThumbsUp,
  MessageSquareWarning,
  ImageOff,
  Upload,
  ClipboardPaste,
  Trash2
} from 'lucide-react';
import { useOMSCard } from '../lib/store';
import { compressImage } from '../lib/imageCompressor';
import { getCountdownInfo, getDeliveryTimeInfo, formatTo12Hour } from '../lib/timeUtils';
import { getDeliveredByDisplayName } from '../lib/orderLogic';
import { printThermalReceipts } from '../lib/thermalPrint';
import { formatWhatsAppPhone, renderWhatsAppTemplate, WhatsAppTemplateType } from './WhatsAppPopup';

export interface OrderCardProps {
  order: Order;
  onView?: (order: Order) => void;
  onEdit?: (order: Order) => void;
  onWhatsApp?: (order: Order, initialType?: WhatsAppTemplateType) => void;
}

export const DELAY_REASONS = [
  '1. Customer Change the Time',
  '2. Kitchen Preparation Delay',
  '3. Outlet Rush',
  '4. Delay to Traffic',
  '5. Delivery Person Not Available'
];
export const CUSTOM_DELAY_VALUE = '__custom__';

// Single shared 30s ticker across all mounted active OrderCards (avoids 30+ individual intervals)
const tickListeners = new Set<() => void>();
let sharedTickInterval: any = null;

function subscribeToSharedTick(cb: () => void) {
  tickListeners.add(cb);
  if (!sharedTickInterval && typeof window !== 'undefined') {
    sharedTickInterval = setInterval(() => {
      tickListeners.forEach((fn) => fn());
    }, 30000);
  }
  return () => {
    tickListeners.delete(cb);
    if (tickListeners.size === 0 && sharedTickInterval) {
      clearInterval(sharedTickInterval);
      sharedTickInterval = null;
    }
  };
}

export const AutoConfirmTimer: React.FC<{ actualDeliveryTime?: string | null; onExpire?: () => void }> = ({ actualDeliveryTime, onExpire }) => {
  const [remainingText, setRemainingText] = useState<string>('30:00');
  const expiredTriggeredRef = React.useRef(false);

  useEffect(() => {
    expiredTriggeredRef.current = false;
  }, [actualDeliveryTime]);

  useEffect(() => {
    const startMs = actualDeliveryTime ? new Date(actualDeliveryTime).getTime() : Date.now();
    const safeStartMs = isNaN(startMs) ? Date.now() : startMs;

    const updateTimer = () => {
      const deadline = safeStartMs + 30 * 60 * 1000;
      const diff = Math.max(0, deadline - Date.now());
      const mins = Math.floor(diff / 60000);
      const secs = Math.floor((diff % 60000) / 1000);
      setRemainingText(`${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`);
      if (diff <= 0 && !expiredTriggeredRef.current) {
        expiredTriggeredRef.current = true;
        if (onExpire) onExpire();
      }
    };

    updateTimer();
    const id = setInterval(updateTimer, 1000);
    return () => clearInterval(id);
  }, [actualDeliveryTime, onExpire]);

  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-black bg-amber-950/95 text-amber-300 border border-amber-500/70 shadow-sm font-mono">
      <Clock className="w-3 h-3 text-amber-400 animate-spin" />
      <span>Auto-Confirm: {remainingText}</span>
    </span>
  );
};

export const OrderCard: React.FC<OrderCardProps> = React.memo(({ order, onView, onEdit, onWhatsApp }) => {
  const {
    updateOrder,
    updateOrderStatus,
    partners,
    selectedOrderIds,
    toggleOrderSelection,
    confirmRiderDelivery,
    session,
    showNotification
  } = useOMSCard();

  const [copiedPhone, setCopiedPhone] = useState(false);
  const [copiedAddress, setCopiedAddress] = useState(false);
  const [advBillInput, setAdvBillInput] = useState(order.advance_bill_number && order.advance_bill_number !== 'N/A' ? order.advance_bill_number : '');
  const [finalBillInput, setFinalBillInput] = useState(order.final_bill_number && order.final_bill_number !== 'N/A' ? order.final_bill_number : '');
  const [previewImageOpen, setPreviewImageOpen] = useState(false);
  const [sendingWaType, setSendingWaType] = useState<string | null>(null);
  const [sentWaType, setSentWaType] = useState<string | null>(null);
  const [isCustomReasonMode, setIsCustomReasonMode] = useState<boolean>(() =>
    Boolean(order.late_reason && !DELAY_REASONS.includes(order.late_reason))
  );
  const [customReasonInput, setCustomReasonInput] = useState<string>(() =>
    order.late_reason && !DELAY_REASONS.includes(order.late_reason) ? order.late_reason : ''
  );
  const [changesNoteInput, setChangesNoteInput] = useState<string>(order.customer_satisfaction_note || '');
  const [showChangesNoteBox, setShowChangesNoteBox] = useState<boolean>(
    order.customer_satisfaction === 'changes_requested'
  );
  const [attachedImgError, setAttachedImgError] = useState(false);
  const [deliveryImgError, setDeliveryImgError] = useState(false);
  const [certImgError, setCertImgError] = useState(false);
  const [isUploadingCertScreenshot, setIsUploadingCertScreenshot] = useState(false);
  const [previewCertOpen, setPreviewCertOpen] = useState(false);
  const certFileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [, setLiveTick] = useState(0);

  useEffect(() => {
    if (order.status === 'delivered' || order.status === 'cancelled') return;
    return subscribeToSharedTick(() => setLiveTick((t) => t + 1));
  }, [order.status]);

  useEffect(() => {
    setAdvBillInput(order.advance_bill_number && order.advance_bill_number !== 'N/A' ? order.advance_bill_number : '');
  }, [order.advance_bill_number]);

  useEffect(() => {
    setFinalBillInput(order.final_bill_number && order.final_bill_number !== 'N/A' ? order.final_bill_number : '');
  }, [order.final_bill_number]);

  useEffect(() => {
    if (!order.late_reason) {
      setCustomReasonInput('');
    } else if (DELAY_REASONS.includes(order.late_reason)) {
      setIsCustomReasonMode(false);
      setCustomReasonInput('');
    } else {
      setIsCustomReasonMode(true);
      setCustomReasonInput(order.late_reason);
    }
  }, [order.late_reason]);

  useEffect(() => {
    setChangesNoteInput(order.customer_satisfaction_note || '');
    setShowChangesNoteBox(order.customer_satisfaction === 'changes_requested');
  }, [order.customer_satisfaction, order.customer_satisfaction_note]);

  const isSelected = Boolean(selectedOrderIds?.includes(order.id));
  const countdown = getCountdownInfo(order);
  const timeInfo = getDeliveryTimeInfo(order);
  const deliveredByDisplay = getDeliveredByDisplayName(order);
  const isPickupOrder = String(order.delivery_type || '').toLowerCase().trim() === 'pickup';

  const totalVal = Number(order.total_amount) || 0;
  const pType = String(order.payment_type || 'due').toLowerCase().trim();
  const isPaidFull = pType === 'full' || pType === 'full_paid' || pType === 'paid' || pType === 'cash' || pType === 'upi' || pType === 'online';
  const advanceVal = isPaidFull ? totalVal : (pType === 'due' ? 0 : (Number(order.advance_amount) || 0));
  const remainingVal = isPaidFull ? 0 : (pType === 'due' ? totalVal : Math.max(0, totalVal - advanceVal));

  const itemPhotoUrl = order.item_image_url && !order.item_image_url.startsWith('[') ? order.item_image_url : '';
  const deliveryPhotoUrl = order.delivery_photo_url && !order.delivery_photo_url.startsWith('[') ? order.delivery_photo_url : '';
  const certScreenshotUrl = order.customer_satisfaction_screenshot && !order.customer_satisfaction_screenshot.startsWith('[') ? order.customer_satisfaction_screenshot : '';
  const attachedPhoto = itemPhotoUrl || deliveryPhotoUrl;

  useEffect(() => {
    setAttachedImgError(false);
  }, [attachedPhoto]);

  useEffect(() => {
    setDeliveryImgError(false);
  }, [deliveryPhotoUrl]);

  useEffect(() => {
    setCertImgError(false);
  }, [certScreenshotUrl]);

  const addressDisplay = isPickupOrder
    ? 'In-Store Pickup'
    : (order.address || order.delivery_address || 'Local Delivery');

  const copyTextToClipboard = (text: string) => {
    if (!text) return;
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).catch(() => {});
      return;
    }
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.left = '-999999px';
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    document.execCommand('copy');
    textArea.remove();
  };

  const handleCopyPhone = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!order.mobile_number) return;
    copyTextToClipboard(order.mobile_number);
    setCopiedPhone(true);
    setTimeout(() => setCopiedPhone(false), 1800);
  };

  const handleCopyAddress = (e: React.MouseEvent) => {
    e.stopPropagation();
    copyTextToClipboard(addressDisplay);
    setCopiedAddress(true);
    setTimeout(() => setCopiedAddress(false), 1800);
  };

  const handleStatusChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    e.stopPropagation();
    const nextStatus = e.target.value as OrderStatus;
    updateOrderStatus(order.id, nextStatus, order.delivery_partner);
  };

  const handlePaymentTypeChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    e.stopPropagation();
    const nextPay = e.target.value as PaymentType;
    const nowTimeStr = formatTo12Hour(new Date().toISOString());
    const changedBy = session?.name || 'Broomies Central Admin';
    const isFull = nextPay === 'full' || nextPay === 'cash' || nextPay === 'online' || nextPay === 'upi';
    const nextAdv = isFull ? totalVal : (nextPay === 'due' ? 0 : advanceVal);
    const nextRem = isFull ? 0 : (nextPay === 'due' ? totalVal : Math.max(0, totalVal - nextAdv));

    updateOrder(order.id, {
      payment_type: nextPay,
      advance_amount: nextAdv,
      remaining_balance: nextRem,
      due_amount: nextRem,
      payment_changed_by: changedBy,
      payment_changed_at: nowTimeStr
    });
  };

  const handleAdvBillBlur = () => {
    const trimmed = advBillInput.trim();
    if (trimmed !== (order.advance_bill_number || '')) {
      updateOrder(order.id, { advance_bill_number: trimmed });
    }
  };

  const handleFinalBillBlur = () => {
    const trimmed = finalBillInput.trim();
    if (trimmed !== (order.final_bill_number || '')) {
      updateOrder(order.id, { final_bill_number: trimmed });
    }
  };

  const handlePartnerChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    e.stopPropagation();
    const nextPartner = e.target.value;
    updateOrder(order.id, {
      delivery_partner: nextPartner || 'Unassigned',
      ...(nextPartner && (order.status === 'pending' || order.status === 'processing')
        ? { status: 'out_for_delivery' as OrderStatus }
        : {})
    });
  };

  const handleDelayReasonChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    e.stopPropagation();
    const reason = e.target.value;
    if (reason === CUSTOM_DELAY_VALUE) {
      setIsCustomReasonMode(true);
      return;
    }
    setIsCustomReasonMode(false);
    setCustomReasonInput('');
    updateOrder(order.id, { late_reason: reason });
  };

  const handleSaveCustomReason = () => {
    const trimmed = customReasonInput.trim();
    if (trimmed !== (order.late_reason || '')) {
      updateOrder(order.id, { late_reason: trimmed });
    }
  };

  const handleMarkSatisfaction = (e: React.MouseEvent, status: 'satisfied' | 'changes_requested') => {
    e.stopPropagation();
    const actor = session?.name || 'Staff';
    const nowIso = new Date().toISOString();
    if (status === 'satisfied') {
      if (order.customer_satisfaction === 'satisfied') {
        updateOrder(order.id, {
          customer_satisfaction: null,
          customer_satisfaction_note: '',
          customer_satisfaction_at: null,
          customer_satisfaction_by: null
        });
        setShowChangesNoteBox(false);
        return;
      }
      updateOrder(order.id, {
        customer_satisfaction: 'satisfied',
        customer_satisfaction_note: '',
        customer_satisfaction_at: nowIso,
        customer_satisfaction_by: actor
      });
      setShowChangesNoteBox(false);
      setChangesNoteInput('');
      showNotification(`✅ Order #${order.order_number} marked: Customer Satisfied with Cake!`);
      return;
    }

    setShowChangesNoteBox(true);
    if (order.customer_satisfaction !== 'changes_requested') {
      updateOrder(order.id, {
        customer_satisfaction: 'changes_requested',
        customer_satisfaction_note: changesNoteInput.trim(),
        customer_satisfaction_at: nowIso,
        customer_satisfaction_by: actor
      });
      showNotification(`⚠️ Order #${order.order_number} marked: Customer Wants Some Changes!`);
    }
  };

  const handleSaveChangesNote = (e?: React.SyntheticEvent) => {
    if (e) e.stopPropagation();
    const trimmed = changesNoteInput.trim();
    updateOrder(order.id, {
      customer_satisfaction: 'changes_requested',
      customer_satisfaction_note: trimmed,
      customer_satisfaction_at: new Date().toISOString(),
      customer_satisfaction_by: session?.name || 'Staff'
    });
    showNotification(`📝 Saved customer change request for Order #${order.order_number}`);
  };

  const handleClearSatisfaction = (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowChangesNoteBox(false);
    setChangesNoteInput('');
    updateOrder(order.id, {
      customer_satisfaction: null,
      customer_satisfaction_note: '',
      customer_satisfaction_screenshot: '',
      customer_satisfaction_at: null,
      customer_satisfaction_by: null
    });
  };

  const attachCertScreenshotFile = async (file: File) => {
    if (!file || !file.type.startsWith('image/')) return;
    setIsUploadingCertScreenshot(true);
    try {
      const compressed = await compressImage(file, 900, 0.75);
      updateOrder(order.id, {
        customer_satisfaction: 'satisfied',
        customer_satisfaction_note: '',
        customer_satisfaction_screenshot: compressed,
        customer_satisfaction_at: new Date().toISOString(),
        customer_satisfaction_by: session?.name || 'Staff'
      });
      showNotification(`📸 Certified screenshot attached to Order #${order.order_number}!`);
    } catch {
      showNotification(`⚠️ Could not process screenshot for Order #${order.order_number}`);
    } finally {
      setIsUploadingCertScreenshot(false);
    }
  };

  const handleCertScreenshotPaste = (e: React.ClipboardEvent) => {
    if (order.customer_satisfaction !== 'satisfied') return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          e.stopPropagation();
          attachCertScreenshotFile(file);
          break;
        }
      }
    }
  };

  const handleCertScreenshotFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    e.stopPropagation();
    const file = e.target.files?.[0];
    if (file) {
      attachCertScreenshotFile(file);
    }
    e.target.value = '';
  };

  const handleCertScreenshotDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const file = e.dataTransfer?.files?.[0];
    if (file && file.type.startsWith('image/')) {
      attachCertScreenshotFile(file);
    }
  };

  const handleRemoveCertScreenshot = (e: React.MouseEvent) => {
    e.stopPropagation();
    updateOrder(order.id, {
      customer_satisfaction_screenshot: ''
    });
    showNotification(`🗑️ Removed certified screenshot for Order #${order.order_number}`);
  };

  const handlePrintSingle = (e: React.MouseEvent) => {
    e.stopPropagation();
    printThermalReceipts([order]);
  };

  const handleQuickWA = async (e: React.MouseEvent, type: 'confirm' | 'dispatch' | 'reminder' | 'pickup') => {
    e.stopPropagation();
    if (sendingWaType) return;
    setSendingWaType(type);
    const cleanPhone = formatWhatsAppPhone(order.mobile_number);
    const msg = renderWhatsAppTemplate(type, order);

    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: order.mobile_number,
          message: msg,
          orderNumber: order.order_number,
          customerName: order.customer_name,
          orderId: order.id,
          type,
          orderData: {
            order_number: order.order_number,
            customer_name: order.customer_name,
            item_type: order.item_type,
            quantity: order.quantity,
            name_on_cake: order.name_on_cake,
            cake_color: order.cake_color,
            icing_type: order.icing_type,
            cake_type: order.cake_type,
            cake_tier: order.cake_tier,
            remarks: order.remarks,
            delivery_type: order.delivery_type,
            address: order.address || order.delivery_address,
            total_amount: order.total_amount,
            advance_amount: order.advance_amount,
            remaining_balance: order.remaining_balance,
            payment_type: order.payment_type,
            delivery_date: order.delivery_date || order.order_date,
            delivery_time_expected: order.delivery_time_expected || order.order_time,
            delivery_partner: order.delivery_partner,
            delivered_by: order.delivered_by,
            otp: order.otp,
            outlet: order.outlet
          }
        })
      });
      const data = await res.json();
      setSendingWaType(null);
      if (res.ok && data.success && !data.queued) {
        setSentWaType(type);
        setTimeout(() => setSentWaType((curr) => (curr === type ? null : curr)), 2500);
        showNotification(`⚡ WhatsApp ${type.toUpperCase()} message sent automatically to +${cleanPhone}!`);
        return;
      }
      if (data.queued) {
        setSentWaType(type);
        setTimeout(() => setSentWaType((curr) => (curr === type ? null : curr)), 2500);
        showNotification(`📦 Order #${order.order_number} ${type.toUpperCase()} queued in Outbox — opening WhatsApp sender!`);
        if (onWhatsApp) {
          onWhatsApp(order, type);
        }
        return;
      }
    } catch {
      setSendingWaType(null);
    }

    if (onWhatsApp) {
      onWhatsApp(order, type);
    }
  };

  const getStatusSelectStyle = (status: OrderStatus) => {
    switch (status) {
      case 'delivered':
        return 'bg-emerald-950/90 text-emerald-300 border-emerald-500/60';
      case 'out_for_delivery':
        return 'bg-blue-950/90 text-blue-300 border-blue-500/60';
      case 'processing':
      case 'preparing':
      case 'ready':
        return 'bg-amber-950/90 text-amber-300 border-amber-500/60';
      case 'cancelled':
      case 'missed':
        return 'bg-slate-900 text-rose-400 border-rose-500/50';
      default:
        return 'bg-[#351329] text-rose-300 border-rose-500/50';
    }
  };

  return (
    <>
      <div
        onClick={() => onView && onView(order)}
        className="ticket-wrapper cursor-pointer select-none"
      >
        <div className={`ticket ${isSelected ? 'ring-2 ring-purple-500' : ''}`}>
          {/* TOP MAIN TICKET SECTION */}
          <div className="t-main">
            <div className="t-content space-y-3">
              {/* Row 1: BROOMIES Logo + Checkbox + #OrderNum + Outlet Pill */}
              <div className="flex items-center justify-between gap-2">
                <div className="t-logo">
                  <Layers className="w-4 h-4 text-purple-400 shrink-0" />
                  <span className="tracking-wider font-black text-white text-xs sm:text-sm">BROOMIES</span>
                </div>

                <div className="flex items-center gap-1.5">
                  {toggleOrderSelection && (
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleOrderSelection(order.id)}
                      className="w-4 h-4 rounded bg-white border-slate-300 text-purple-600 focus:ring-purple-500 cursor-pointer"
                      title="Select for Batch Thermal Print"
                    />
                  )}
                  <span className="t-type">#{order.order_number}</span>
                  <span className="px-2.5 py-1 rounded-lg bg-[#231242] border border-purple-500/50 text-purple-200 text-[10px] font-black uppercase tracking-wider flex items-center gap-1">
                    <span className="text-rose-400">📍</span>
                    <span>{order.outlet || 'SECTOR 31'}</span>
                  </span>
                </div>
              </div>

              {/* Row 2: Phone Number + Copy Button & Order # + WA Button */}
              <div className="space-y-1">
                <div className="flex items-center gap-2.5">
                  <Phone className="w-4 h-4 text-purple-400 shrink-0" />
                  <span className="text-lg sm:text-xl font-black text-white tracking-tight font-mono">
                    {order.mobile_number || 'N/A'}
                  </span>
                  {order.mobile_number && (
                    <button
                      type="button"
                      onClick={handleCopyPhone}
                      className="px-2.5 py-0.5 rounded-lg bg-[#251346] hover:bg-purple-900 border border-purple-500/50 text-purple-300 text-[11px] font-bold inline-flex items-center gap-1 transition cursor-pointer"
                    >
                      {copiedPhone ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedPhone ? 'Copied' : 'Copy'}</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-xs text-slate-400 font-medium">
                    {order.customer_name && !order.customer_name.startsWith('Customer #')
                      ? `${order.customer_name} • Order #${order.order_number}`
                      : `Order #${order.order_number}`}
                  </span>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onWhatsApp) onWhatsApp(order);
                    }}
                    className="px-2.5 py-0.5 rounded-lg bg-emerald-950/90 hover:bg-emerald-900 border border-emerald-500/60 text-emerald-400 text-[11px] font-extrabold inline-flex items-center gap-1 transition cursor-pointer"
                  >
                    <MessageCircle className="w-3 h-3" />
                    <span>WA</span>
                  </button>
                </div>
              </div>

              {/* Row 3: Status Dropdown + Countdown Pill + Eye / Edit / Print Icons */}
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <select
                  value={order.status}
                  onClick={(e) => e.stopPropagation()}
                  onChange={handleStatusChange}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-black uppercase tracking-wider border cursor-pointer focus:outline-none ${getStatusSelectStyle(order.status)}`}
                >
                  <option value="pending" className="bg-slate-900 text-rose-300">PENDING</option>
                  <option value="processing" className="bg-slate-900 text-amber-300">PROCESSING</option>
                  <option value="out_for_delivery" className="bg-slate-900 text-blue-300">OUT FOR DELIVERY</option>
                  <option value="delivered" className="bg-slate-900 text-emerald-300">
                    {isPickupOrder ? 'PICKUP' : 'DELIVERED'}
                  </option>
                  <option value="on_hold" className="bg-slate-900 text-purple-300">ON HOLD</option>
                  <option value="cancelled" className="bg-slate-900 text-slate-400">CANCELLED</option>
                  <option value="missed" className="bg-slate-900 text-rose-400">MISSED</option>
                </select>

                <span
                  className={`px-2.5 py-1 rounded-full text-[10px] font-extrabold inline-flex items-center gap-1 truncate ${
                    timeInfo.isOverdue
                      ? 'bg-[#3b1224] text-rose-300 border border-rose-500/50'
                      : countdown.badgeColorClass
                  }`}
                >
                  {timeInfo.isOverdue && <AlertTriangle className="w-3 h-3 text-rose-400 shrink-0" />}
                  <span className="truncate">{countdown.text}</span>
                </span>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onView) onView(order);
                    }}
                    className="w-7 h-7 rounded-lg bg-[#141a38] hover:bg-indigo-900 border border-indigo-500/50 text-indigo-300 flex items-center justify-center transition cursor-pointer"
                    title="View Order"
                  >
                    <Eye className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onEdit) onEdit(order);
                    }}
                    className="w-7 h-7 rounded-lg bg-[#241342] hover:bg-purple-900 border border-purple-500/50 text-purple-300 flex items-center justify-center transition cursor-pointer"
                    title="Edit Order"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={handlePrintSingle}
                    className="w-7 h-7 rounded-lg bg-[#0c2924] hover:bg-emerald-900 border border-emerald-500/50 text-emerald-400 flex items-center justify-center transition cursor-pointer"
                    title="Print Thermal Receipt"
                  >
                    <Printer className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Row 4: BAKERY ITEM Box */}
              <div className="bg-[#0d1122]/95 border border-indigo-950/90 rounded-xl p-3 space-y-2.5">
                <div>
                  <span className="text-[10px] font-extrabold uppercase tracking-widest text-slate-400 block mb-0.5">
                    BAKERY ITEM
                  </span>
                  <div className="text-sm font-black text-white leading-snug">
                    <span>{order.item_type || 'Bakery Cake'}</span>{' '}
                    {order.quantity && (
                      <span className="text-purple-300 font-extrabold">({order.quantity})</span>
                    )}
                  </div>
                </div>

                {/* CAKE NAME Banner */}
                <div className="px-3 py-1.5 rounded-lg bg-[#2b0f26] border border-pink-500/50 flex items-center gap-2 text-xs font-extrabold text-pink-300">
                  <Cake className="w-3.5 h-3.5 text-pink-400 shrink-0" />
                  <span className="truncate">
                    CAKE NAME: <strong className="text-white">&ldquo;{order.name_on_cake || '.'}&rdquo;</strong>
                  </span>
                </div>

                {/* 3-Column Footer inside Bakery Item Box: OUTLET | EXP DELIVERY | DELAY STATUS */}
                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-indigo-950/80">
                  <div>
                    <span className="text-[9px] font-extrabold uppercase tracking-wider text-slate-400 block">
                      OUTLET
                    </span>
                    <span className="text-xs font-black text-purple-200">
                      {order.outlet || 'Sector 31'}
                    </span>
                  </div>

                  <div>
                    <span className="text-[9px] font-extrabold uppercase tracking-wider text-slate-400 block">
                      EXP DELIVERY
                    </span>
                    <span className="text-xs font-extrabold font-mono text-indigo-300">
                      {formatTo12Hour(order.delivery_time_expected || order.order_time) || '06:00 PM'}
                    </span>
                  </div>

                  <div>
                    <span className="text-[9px] font-extrabold uppercase tracking-wider text-slate-400 block">
                      DELAY STATUS
                    </span>
                    <span
                      className={`text-xs font-extrabold font-mono ${
                        timeInfo.delayMinutes > 0 ? 'text-rose-400' : 'text-emerald-400'
                      }`}
                    >
                      {timeInfo.delayMinutes > 0 ? `${timeInfo.delayMinutes} min Delay` : 'On Time'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Row 5: Attached Cake/Item Photo Banner */}
              {attachedPhoto && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setPreviewImageOpen(true);
                  }}
                  className="bg-[#0d1122]/95 border border-indigo-950/90 hover:border-purple-500/50 rounded-xl p-2.5 flex items-center justify-between gap-3 transition"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {!attachedImgError ? (
                      <img
                        src={attachedPhoto}
                        alt="Attached Cake"
                        referrerPolicy="no-referrer"
                        onError={() => setAttachedImgError(true)}
                        className="w-11 h-11 rounded-lg object-cover border border-slate-700 shrink-0 bg-slate-900"
                      />
                    ) : (
                      <div className="w-11 h-11 rounded-lg border border-slate-700 shrink-0 bg-slate-900 flex items-center justify-center text-slate-500">
                        <ImageOff className="w-4 h-4" />
                      </div>
                    )}
                    <span className="text-xs font-bold text-slate-200 truncate">
                      {attachedImgError ? 'Tap to preview / reload cake photo' : 'Click to view attached cake/item photo'}
                    </span>
                  </div>
                  <Eye className="w-4 h-4 text-purple-400 shrink-0 mr-1" />
                </div>
              )}

              {/* Row 6: Location / Pickup Bar + Copy Button */}
              <div className="bg-[#0d1122]/95 border border-indigo-950/90 rounded-xl px-3 py-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <MapPin className="w-4 h-4 text-purple-400 shrink-0" />
                  <span className="text-xs font-bold text-slate-200 truncate" title={addressDisplay}>
                    {addressDisplay}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={handleCopyAddress}
                  className="px-2.5 py-1 rounded-lg bg-[#251346] hover:bg-purple-900 border border-purple-500/50 text-purple-200 text-[11px] font-bold inline-flex items-center gap-1 shrink-0 transition cursor-pointer"
                >
                  {copiedAddress ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedAddress ? 'Copied' : 'Copy'}</span>
                </button>
              </div>

              {/* Row 7: WA Quick Buttons */}
              <div
                onClick={(e) => e.stopPropagation()}
                className="flex items-center gap-2 flex-wrap"
              >
                <span className="text-[11px] font-bold text-slate-400">WA Quick:</span>
                <button
                  type="button"
                  disabled={sendingWaType === 'confirm'}
                  onClick={(e) => handleQuickWA(e, 'confirm')}
                  className="px-2.5 py-1 rounded-lg bg-[#0c2924] hover:bg-emerald-900 border border-emerald-500/50 text-emerald-300 text-[11px] font-bold transition cursor-pointer inline-flex items-center gap-1"
                >
                  {sendingWaType === 'confirm' ? 'Sending...' : sentWaType === 'confirm' ? '✓ Sent' : 'Confirm'}
                </button>
                {String(order.delivery_type || '').toLowerCase().trim() === 'pickup' ? (
                  <button
                    type="button"
                    disabled={sendingWaType === 'pickup'}
                    onClick={(e) => handleQuickWA(e, 'pickup')}
                    className="px-2.5 py-1 rounded-lg bg-[#241342] hover:bg-purple-900 border border-purple-500/50 text-purple-300 text-[11px] font-bold transition cursor-pointer inline-flex items-center gap-1"
                  >
                    {sendingWaType === 'pickup' ? 'Sending...' : sentWaType === 'pickup' ? '✓ Sent' : '🛍️ Ready for Pickup'}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={sendingWaType === 'dispatch'}
                    onClick={(e) => handleQuickWA(e, 'dispatch')}
                    className="px-2.5 py-1 rounded-lg bg-[#122244] hover:bg-blue-900 border border-blue-500/50 text-blue-300 text-[11px] font-bold transition cursor-pointer inline-flex items-center gap-1"
                  >
                    {sendingWaType === 'dispatch' ? 'Sending...' : sentWaType === 'dispatch' ? '✓ Sent' : 'Dispatch'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={sendingWaType === 'reminder'}
                  onClick={(e) => handleQuickWA(e, 'reminder')}
                  className="px-2.5 py-1 rounded-lg bg-[#2e1e0f] hover:bg-amber-900 border border-amber-500/50 text-amber-300 text-[11px] font-bold transition cursor-pointer inline-flex items-center gap-1"
                >
                  {sendingWaType === 'reminder' ? 'Sending...' : sentWaType === 'reminder' ? '✓ Sent' : 'Reminder'}
                </button>
              </div>

              {/* Row 7b: Customer Cake Photo Satisfaction Feedback */}
              <div
                onClick={(e) => e.stopPropagation()}
                onPaste={handleCertScreenshotPaste}
                className={`rounded-xl p-2.5 border space-y-2 transition ${
                  order.customer_satisfaction === 'satisfied'
                    ? 'bg-emerald-950/35 border-emerald-500/50'
                    : order.customer_satisfaction === 'changes_requested'
                    ? 'bg-amber-950/35 border-amber-500/50'
                    : 'bg-[#0d1122]/95 border-indigo-950/90'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
                    Cake Photo Feedback:
                  </span>
                  {order.customer_satisfaction && (
                    <button
                      type="button"
                      onClick={handleClearSatisfaction}
                      className="text-[10px] font-bold text-slate-400 hover:text-white inline-flex items-center gap-0.5 cursor-pointer"
                      title="Clear feedback"
                    >
                      <X className="w-3 h-3" />
                      <span>Clear</span>
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={(e) => handleMarkSatisfaction(e, 'satisfied')}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-black border inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
                      order.customer_satisfaction === 'satisfied'
                        ? 'bg-emerald-600 text-white border-emerald-400 shadow-sm shadow-emerald-950/60'
                        : 'bg-[#0b231d] hover:bg-emerald-950 text-emerald-300 border-emerald-500/40'
                    }`}
                  >
                    <ThumbsUp className="w-3.5 h-3.5 shrink-0" />
                    <span>{order.customer_satisfaction === 'satisfied' ? '✓ Satisfied' : 'Satisfied'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={(e) => handleMarkSatisfaction(e, 'changes_requested')}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-black border inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
                      order.customer_satisfaction === 'changes_requested'
                        ? 'bg-amber-600 text-slate-950 border-amber-300 shadow-sm shadow-amber-950/60'
                        : 'bg-[#2a1a0d] hover:bg-amber-950 text-amber-300 border-amber-500/40'
                    }`}
                  >
                    <MessageSquareWarning className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {order.customer_satisfaction === 'changes_requested' ? '⚠ Wants Changes' : 'Wants Some Changes'}
                    </span>
                  </button>
                </div>

                {order.customer_satisfaction === 'satisfied' && (
                  <div
                    tabIndex={0}
                    onPaste={handleCertScreenshotPaste}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onDrop={handleCertScreenshotDrop}
                    className="rounded-lg border border-dashed border-emerald-500/50 bg-[#071813]/90 p-2 focus:outline-none focus:ring-2 focus:ring-emerald-400/70 transition"
                  >
                    <input
                      ref={certFileInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handleCertScreenshotFileSelect}
                      className="hidden"
                    />
                    {certScreenshotUrl && !certImgError ? (
                      <div className="flex items-center gap-2.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewCertOpen(true);
                          }}
                          className="w-12 h-12 rounded-lg overflow-hidden border border-emerald-400/60 bg-black shrink-0 cursor-pointer hover:opacity-90 transition"
                          title="Click to view certified screenshot"
                        >
                          <img
                            src={certScreenshotUrl}
                            alt="Certified Screenshot"
                            referrerPolicy="no-referrer"
                            onError={() => setCertImgError(true)}
                            className="w-full h-full object-cover"
                          />
                        </button>
                        <div className="flex-1 min-w-0 space-y-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] font-black uppercase tracking-wider text-emerald-300 truncate">
                              ✓ Certified Screenshot
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                certFileInputRef.current?.click();
                              }}
                              className="px-2 py-0.5 rounded bg-emerald-900/70 hover:bg-emerald-800 border border-emerald-500/40 text-emerald-200 text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Upload className="w-2.5 h-2.5" />
                              <span>Select</span>
                            </button>
                            <button
                              type="button"
                              onClick={handleRemoveCertScreenshot}
                              className="px-2 py-0.5 rounded bg-rose-950/70 hover:bg-rose-900 border border-rose-500/40 text-rose-300 text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Trash2 className="w-2.5 h-2.5" />
                              <span>Remove</span>
                            </button>
                            <span className="text-[9px] text-emerald-400/75 font-mono">
                              or Ctrl+V
                            </span>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <ClipboardPaste className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <div className="min-w-0">
                            <div className="text-[10px] font-extrabold text-emerald-200 truncate">
                              {isUploadingCertScreenshot ? 'Attaching screenshot...' : 'Attach Certified Screenshot'}
                            </div>
                            <div className="text-[9px] text-emerald-300/75 truncate">
                              Click here & press <span className="font-mono font-bold text-emerald-200">Ctrl+V</span> to paste or select
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={isUploadingCertScreenshot}
                          onClick={(e) => {
                            e.stopPropagation();
                            certFileInputRef.current?.click();
                          }}
                          className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-black inline-flex items-center gap-1 shrink-0 transition cursor-pointer disabled:opacity-50"
                        >
                          <Upload className="w-3 h-3" />
                          <span>Select</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {(showChangesNoteBox || order.customer_satisfaction === 'changes_requested') && (
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <input
                      type="text"
                      value={changesNoteInput}
                      onChange={(e) => setChangesNoteInput(e.target.value)}
                      onBlur={() => {
                        if (changesNoteInput.trim() !== (order.customer_satisfaction_note || '')) {
                          handleSaveChangesNote();
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleSaveChangesNote(e);
                        }
                      }}
                      placeholder="What changes did customer ask for?"
                      className="flex-1 min-w-0 bg-[#090c18] border border-amber-500/50 rounded-lg px-2.5 py-1 text-[11px] font-semibold text-amber-100 placeholder-amber-200/40 focus:outline-none focus:border-amber-400"
                    />
                    <button
                      type="button"
                      onClick={(e) => handleSaveChangesNote(e)}
                      className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-black shrink-0 transition cursor-pointer"
                    >
                      Save
                    </button>
                  </div>
                )}
              </div>

              {/* Row 8: PAYMENT Box with Audit Line */}
              <div
                onClick={(e) => e.stopPropagation()}
                className="bg-[#0d1122]/95 border border-indigo-950/90 rounded-xl p-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 shrink-0">
                    PAYMENT:
                  </span>

                  <select
                    value={isPaidFull ? 'full' : pType === 'part' ? 'part' : 'due'}
                    onChange={handlePaymentTypeChange}
                    className={`flex-1 min-w-0 rounded-lg px-2.5 py-1.5 text-[11px] font-black uppercase border cursor-pointer focus:outline-none ${
                      remainingVal > 0
                        ? 'bg-[#351123] border-rose-500/50 text-rose-200'
                        : 'bg-emerald-950/80 border-emerald-500/50 text-emerald-200'
                    }`}
                  >
                    <option value="due" className="bg-slate-900 text-rose-300">
                      PAY ON DELIVERY / DUE (₹{totalVal.toLocaleString('en-IN')})
                    </option>
                    <option value="full" className="bg-slate-900 text-emerald-300">
                      PAID FULL (₹{totalVal.toLocaleString('en-IN')})
                    </option>
                    <option value="part" className="bg-slate-900 text-amber-300">
                      PARTIAL ADVANCE (Adv: ₹{advanceVal.toLocaleString('en-IN')})
                    </option>
                  </select>

                  <span
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-extrabold font-mono whitespace-nowrap border ${
                      remainingVal > 0
                        ? 'bg-[#351123] border-rose-500/50 text-rose-300'
                        : 'bg-emerald-950/80 border-emerald-500/50 text-emerald-300'
                    }`}
                  >
                    {remainingVal > 0
                      ? `Due: ₹${remainingVal.toLocaleString('en-IN')}`
                      : `Paid: ₹${totalVal.toLocaleString('en-IN')}`}
                  </span>
                </div>

                <div className="text-[10px] font-mono text-slate-400">
                  <span className="text-purple-400 font-bold">Audit:</span>{' '}
                  <span>
                    By {order.payment_changed_by || 'Broomies Central Admin'} (
                    {formatTo12Hour(order.payment_changed_at || order.updated_at || order.order_time) || '06:00 PM'})
                  </span>
                </div>
              </div>

              {/* Row 9: BILL NUMBERS (बिल नंबर) Directly Editable Box */}
              <div
                onClick={(e) => e.stopPropagation()}
                className="bg-[#0d1122]/95 border border-purple-500/30 rounded-xl p-3 space-y-2"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-extrabold text-purple-200 uppercase flex items-center gap-1.5">
                    <Edit2 className="w-3 h-3 text-purple-400" />
                    <span>BILL NUMBERS (बिल नंबर)</span>
                  </span>
                  <span className="text-[10px] text-slate-400 font-medium">Directly Editable</span>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#090c18] border border-amber-500/50">
                    <span className="text-[10px] font-extrabold text-amber-400 whitespace-nowrap">Adv Bill:</span>
                    <input
                      type="text"
                      value={advBillInput}
                      onChange={(e) => setAdvBillInput(e.target.value)}
                      onBlur={handleAdvBillBlur}
                      onKeyDown={(e) => e.key === 'Enter' && handleAdvBillBlur()}
                      placeholder="e.g. ADV-101"
                      className="w-full min-w-0 bg-transparent text-xs font-mono font-bold text-amber-200 placeholder-slate-500 focus:outline-none"
                    />
                  </div>

                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#090c18] border border-emerald-500/50">
                    <span className="text-[10px] font-extrabold text-emerald-400 whitespace-nowrap">Final Bill:</span>
                    <input
                      type="text"
                      value={finalBillInput}
                      onChange={(e) => setFinalBillInput(e.target.value)}
                      onBlur={handleFinalBillBlur}
                      onKeyDown={(e) => e.key === 'Enter' && handleFinalBillBlur()}
                      placeholder="e.g. 8747"
                      className="w-full min-w-0 bg-transparent text-xs font-mono font-bold text-white placeholder-slate-500 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Row 10: Partner Selector Row */}
              <div
                onClick={(e) => e.stopPropagation()}
                className="flex items-center justify-between gap-3 pt-0.5"
              >
                <span className="text-xs text-slate-400 font-semibold flex items-center gap-1.5">
                  <Truck className="w-3.5 h-3.5 text-purple-400" />
                  <span>Partner:</span>
                </span>

                <select
                  value={order.delivery_partner && order.delivery_partner !== 'Unassigned' ? order.delivery_partner : ''}
                  onChange={handlePartnerChange}
                  className="bg-[#0d1122] border border-indigo-900/80 rounded-lg px-3 py-1.5 text-xs font-bold text-white min-w-[165px] focus:outline-none focus:border-purple-500 cursor-pointer"
                >
                  <option value="">-- Unassigned --</option>
                  {partners.map((p) => (
                    <option key={p.id} value={p.name}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* Row 11: DELAY REASON Dropdown (Only visible when delay > 30 mins or late_reason already exists) */}
              {(timeInfo.delayMinutes > 30 || Boolean(order.late_reason)) && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="space-y-1.5 pt-0.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider text-rose-400">
                      DELAY REASON {timeInfo.delayMinutes > 0 ? `(${timeInfo.delayMinutes}m Delay)` : ''}
                    </span>
                    {order.late_reason && (
                      <span className="text-[10px] font-extrabold text-emerald-400">
                        SAVED ✓
                      </span>
                    )}
                  </div>

                  <select
                    value={
                      isCustomReasonMode
                        ? CUSTOM_DELAY_VALUE
                        : order.late_reason && DELAY_REASONS.includes(order.late_reason)
                        ? order.late_reason
                        : ''
                    }
                    onChange={handleDelayReasonChange}
                    className="w-full bg-[#1f0e22] border border-rose-500/40 rounded-xl px-3 py-2 text-xs font-semibold text-white focus:outline-none focus:border-rose-400 cursor-pointer"
                  >
                    <option value="" className="bg-slate-900 text-slate-400">
                      -- Select Delay Reason --
                    </option>
                    {DELAY_REASONS.map((r) => (
                      <option key={r} value={r} className="bg-slate-900 text-white">
                        {r}
                      </option>
                    ))}
                    <option value={CUSTOM_DELAY_VALUE} className="bg-slate-900 text-amber-300 font-bold">
                      Custom Issue (Please Type)
                    </option>
                  </select>

                  {isCustomReasonMode && (
                    <div className="flex items-center gap-1.5 pt-1">
                      <input
                        type="text"
                        value={customReasonInput}
                        onChange={(e) => setCustomReasonInput(e.target.value)}
                        onBlur={handleSaveCustomReason}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleSaveCustomReason();
                          }
                        }}
                        placeholder="Custom issue please type..."
                        className="flex-1 min-w-0 bg-[#140917] border border-rose-500/60 rounded-xl px-3 py-1.5 text-xs font-semibold text-white placeholder-rose-300/50 focus:outline-none focus:border-rose-400"
                      />
                      <button
                        type="button"
                        onClick={handleSaveCustomReason}
                        className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold shrink-0 transition cursor-pointer"
                      >
                        Save
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Rider Marked Delivered vs Pickup Action / Delivered History Stamp */}
              {order.status === 'delivered' && Boolean(order.delivery_confirmation_pending) ? (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="bg-gradient-to-r from-emerald-950/95 via-[#0f2922] to-amber-950/80 border-2 border-emerald-400/90 rounded-xl p-3 space-y-2.5 shadow-lg shadow-emerald-950/60"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5 text-xs font-black text-emerald-300 uppercase tracking-wide">
                      <span>🚴 Delivery Completed By: <strong className="text-white underline decoration-emerald-400">{deliveredByDisplay}</strong></span>
                    </div>
                    <AutoConfirmTimer
                      actualDeliveryTime={order.actual_delivery_time || order.updated_at}
                      onExpire={() => confirmRiderDelivery && confirmRiderDelivery(order.id, true)}
                    />
                  </div>
                  <div className="text-[11px] text-slate-200 font-semibold flex items-center justify-between">
                    <span>Delivered at: <strong className="font-mono text-emerald-300">{timeInfo.actualFormatted}</strong></span>
                    {order.otp && (
                      <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-emerald-900/60 border border-emerald-500/40 text-emerald-200">
                        OTP Verified: #{order.otp}
                      </span>
                    )}
                  </div>
                  {deliveryPhotoUrl && (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewImageOpen(true);
                      }}
                      className="flex items-center gap-2.5 p-2 rounded-lg bg-black/40 border border-emerald-500/40 cursor-pointer hover:border-emerald-400 transition"
                    >
                      {!deliveryImgError ? (
                        <img
                          src={deliveryPhotoUrl}
                          alt="Delivery Proof"
                          referrerPolicy="no-referrer"
                          onError={() => setDeliveryImgError(true)}
                          className="w-10 h-10 rounded-lg object-cover border border-emerald-400/60 shrink-0"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-lg border border-emerald-400/60 shrink-0 bg-slate-900 flex items-center justify-center text-emerald-400">
                          <ImageOff className="w-4 h-4" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <span className="text-[11px] font-extrabold text-emerald-300 block">📸 Proof of Delivery Photo</span>
                        <span className="text-[10px] text-slate-300 block truncate">Click to view full rider proof image</span>
                      </div>
                      <Eye className="w-4 h-4 text-emerald-300 shrink-0" />
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => confirmRiderDelivery && confirmRiderDelivery(order.id, false)}
                    className="w-full py-2.5 px-3 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-400 hover:from-emerald-400 hover:to-teal-300 text-slate-950 text-xs font-black uppercase tracking-wider shadow-md flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    <Check className="w-4 h-4 stroke-[3]" />
                    <span>Confirm Delivery (Or Auto-Confirms in 30m)</span>
                  </button>
                </div>
              ) : order.status !== 'delivered' && order.status !== 'cancelled' && isPickupOrder ? (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="pt-1"
                >
                  <button
                    type="button"
                    onClick={() => updateOrderStatus(order.id, 'delivered')}
                    className="w-full py-2 px-3 rounded-xl bg-emerald-950/90 hover:bg-emerald-800 border border-emerald-500/60 text-emerald-300 hover:text-white text-xs font-black uppercase tracking-wider flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>🛍️ Mark Pickup (Move to History)</span>
                  </button>
                </div>
              ) : order.status === 'delivered' ? (
                <div className="bg-emerald-950/40 border border-emerald-500/40 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-bold text-emerald-300 truncate">
                    ✓ {isPickupOrder ? 'Pickup' : 'Delivered'} ({deliveredByDisplay})
                  </span>
                  <span className="font-mono font-bold text-emerald-200 shrink-0">
                    {order.delivery_date || order.order_date} • {timeInfo.actualFormatted}
                  </span>
                </div>
              ) : null}
            </div>
          </div>

          {/* PERFORATION DIVIDER */}
          <div className="t-perforation">
            <div className="t-perf-line" />
          </div>

          {/* BOTTOM TICKET STUB: Barcode + ORD-# + TOTAL AMOUNT */}
          <div className="t-stub">
            <div className="t-barcode-container">
              <div className="t-barcode" />
              <div className="t-barcode-id">ORD-#{order.order_number}</div>
            </div>

            <div className="t-admit">
              <div className="t-admit-text">TOTAL AMOUNT</div>
              <div className="t-admit-num font-mono">
                ₹{totalVal.toLocaleString('en-IN')}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Quick Lightbox Modal when clicking attached photo */}
      {previewImageOpen && attachedPhoto && (
        <div
          onClick={() => setPreviewImageOpen(false)}
          className="fixed inset-0 z-[90] bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative bg-[#0e111d] border border-purple-500/40 rounded-2xl p-3 max-w-lg w-full shadow-2xl"
          >
            <div className="flex items-center justify-between pb-2 mb-2 border-b border-indigo-950">
              <span className="text-xs font-extrabold text-white">
                Order #{order.order_number} — {order.item_type}
              </span>
              <button
                type="button"
                onClick={() => setPreviewImageOpen(false)}
                className="p-1 rounded-lg bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 max-h-[78vh] overflow-y-auto">
              {itemPhotoUrl && (
                <div className="space-y-1">
                  {deliveryPhotoUrl && deliveryPhotoUrl !== itemPhotoUrl && (
                    <span className="text-[10px] font-extrabold uppercase tracking-wider text-purple-300">
                      Cake / Reference Photo
                    </span>
                  )}
                  <img
                    src={itemPhotoUrl}
                    alt={order.item_type}
                    referrerPolicy="no-referrer"
                    className="w-full max-h-[65vh] object-contain rounded-xl bg-black"
                  />
                </div>
              )}
              {deliveryPhotoUrl && deliveryPhotoUrl !== itemPhotoUrl && (
                <div className="space-y-1">
                  {itemPhotoUrl && (
                    <span className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-300">
                      Delivery Proof Photo
                    </span>
                  )}
                  <img
                    src={deliveryPhotoUrl}
                    alt="Delivery Proof"
                    referrerPolicy="no-referrer"
                    className="w-full max-h-[65vh] object-contain rounded-xl bg-black"
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* Lightbox Modal for Certified Screenshot */}
      {previewCertOpen && certScreenshotUrl && (
        <div
          onClick={() => setPreviewCertOpen(false)}
          className="fixed inset-0 z-[95] bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative bg-[#0e111d] border border-emerald-500/40 rounded-2xl p-3 max-w-lg w-full shadow-2xl space-y-2"
          >
            <div className="flex items-center justify-between pb-2 border-b border-indigo-950">
              <span className="text-xs font-extrabold text-emerald-300">
                Order #{order.order_number} — Certified Screenshot
              </span>
              <button
                type="button"
                onClick={() => setPreviewCertOpen(false)}
                className="p-1 rounded-lg bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <img
              src={certScreenshotUrl}
              alt={`Certified Screenshot #${order.order_number}`}
              referrerPolicy="no-referrer"
              className="w-full max-h-[70vh] object-contain rounded-xl bg-black"
            />
          </div>
        </div>
      )}
    </>
  );
}, (prevProps, nextProps) => {
  const a = prevProps.order;
  const b = nextProps.order;
  return (
    a === b ||
    (a.id === b.id &&
      a.updated_at === b.updated_at &&
      a.status === b.status &&
      a.payment_type === b.payment_type &&
      a.delivery_partner === b.delivery_partner &&
      Boolean(a.delivery_confirmation_pending) === Boolean(b.delivery_confirmation_pending) &&
      (a.advance_bill_number || '') === (b.advance_bill_number || '') &&
      (a.final_bill_number || '') === (b.final_bill_number || '') &&
      (a.late_reason || '') === (b.late_reason || '') &&
      (a.item_image_url || '') === (b.item_image_url || '') &&
      (a.delivery_photo_url || '') === (b.delivery_photo_url || '') &&
      (a.customer_satisfaction || '') === (b.customer_satisfaction || '') &&
      (a.customer_satisfaction_note || '') === (b.customer_satisfaction_note || '') &&
      (a.customer_satisfaction_screenshot || '') === (b.customer_satisfaction_screenshot || '') &&
      Number(a.total_amount || 0) === Number(b.total_amount || 0) &&
      Number(a.advance_amount || 0) === Number(b.advance_amount || 0) &&
      Number(a.remaining_balance || 0) === Number(b.remaining_balance || 0) &&
      (a.customer_name || '') === (b.customer_name || '') &&
      (a.mobile_number || '') === (b.mobile_number || '') &&
      (a.item_type || '') === (b.item_type || '') &&
      (a.outlet || '') === (b.outlet || '') &&
      (a.delivery_date || '') === (b.delivery_date || '') &&
      (a.delivery_time_expected || '') === (b.delivery_time_expected || '') &&
      (a.delivery_type || '') === (b.delivery_type || '') &&
      (a.delivered_by || '') === (b.delivered_by || ''))
  );
});

export default OrderCard;
