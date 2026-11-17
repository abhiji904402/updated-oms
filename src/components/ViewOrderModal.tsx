import React from 'react';
import { Order, OrderStatus } from '../types';
import { useOMS } from '../lib/store';
import {
  X,
  Edit3,
  Printer,
  Calendar,
  Clock,
  User,
  Phone,
  MapPin,
  ShoppingBag,
  IndianRupee,
  Truck,
  CheckCircle2,
  AlertTriangle,
  MessageCircle,
  Sparkles,
  UserCheck,
  Copy,
  Check,
  Cake,
  ThumbsUp,
  MessageSquareWarning,
  ImageOff,
  Upload,
  ClipboardPaste,
  Trash2
} from 'lucide-react';
import { compressImage } from '../lib/imageCompressor';
import { getDeliveryTimeInfo, formatTo12Hour } from '../lib/timeUtils';
import { getDeliveredByDisplayName } from '../lib/orderLogic';

interface ViewOrderModalProps {
  order: Order | null;
  isOpen: boolean;
  onClose: () => void;
  onEdit: (order: Order) => void;
  onPrintThermal?: (order: Order) => void;
}

export const ViewOrderModal: React.FC<ViewOrderModalProps> = ({
  order,
  isOpen,
  onClose,
  onEdit,
  onPrintThermal
}) => {
  const { updateOrderStatus, updateOrder, session, showNotification } = useOMS();
  const [copiedType, setCopiedType] = React.useState<'phone' | 'address' | null>(null);
  const [changesNote, setChangesNote] = React.useState('');
  const [itemImgError, setItemImgError] = React.useState(false);
  const [deliveryImgError, setDeliveryImgError] = React.useState(false);
  const [isUploadingCert, setIsUploadingCert] = React.useState(false);
  const certInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    setChangesNote(order?.customer_satisfaction_note || '');
    setItemImgError(false);
    setDeliveryImgError(false);
  }, [order?.id, order?.customer_satisfaction_note, order?.item_image_url, order?.delivery_photo_url]);

  if (!isOpen || !order) return null;

  const certScreenshot = order.customer_satisfaction_screenshot && !order.customer_satisfaction_screenshot.startsWith('[')
    ? order.customer_satisfaction_screenshot
    : '';

  const handleAttachCertFile = async (file: File) => {
    if (!file || !file.type.startsWith('image/')) return;
    setIsUploadingCert(true);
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
      setIsUploadingCert(false);
    }
  };

  const handleCertPaste = (e: React.ClipboardEvent) => {
    if (order.customer_satisfaction !== 'satisfied') return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (file) {
          e.preventDefault();
          e.stopPropagation();
          handleAttachCertFile(file);
          break;
        }
      }
    }
  };

  const handleCopyText = (text: string, type: 'phone' | 'address', e: React.MouseEvent) => {
    e.stopPropagation();
    if (!text) return;

    const performCopy = () => {
      if (navigator.clipboard && window.isSecureContext) {
        return navigator.clipboard.writeText(text);
      }
      const textArea = document.createElement('textarea');
      textArea.value = text;
      textArea.style.position = 'fixed';
      textArea.style.left = '-999999px';
      textArea.style.top = '-999999px';
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();
      document.execCommand('copy');
      textArea.remove();
      return Promise.resolve();
    };

    performCopy().then(() => {
      setCopiedType(type);
      setTimeout(() => {
        setCopiedType((prev) => (prev === type ? null : prev));
      }, 2000);
    }).catch((err) => {
      console.error('Failed to copy', err);
    });
  };

  const timeInfo = getDeliveryTimeInfo(order);

  const formattedWhatsAppUrl = (phone: string, text: string) => {
    const cleanPhone = phone.replace(/[^0-9]/g, '');
    return `https://wa.me/${cleanPhone}?text=${encodeURIComponent(text)}`;
  };

  const totalVal = order.total_amount ?? 0;
  const pType = String(order.payment_type || '').toLowerCase().trim();
  const isPaidFull = pType === 'full' || pType === 'full_paid' || pType === 'paid' || pType === 'cash' || pType === 'upi' || pType === 'online';

  const advanceVal = isPaidFull ? totalVal : (pType === 'due' ? 0 : (order.advance_amount ?? 0));
  const remainingVal = isPaidFull ? 0 : (pType === 'due' ? totalVal : (order.remaining_balance ?? Math.max(0, totalVal - advanceVal)));

  const itemDetails = `${order.item_type}${order.quantity ? ` (${order.quantity})` : ''}`;
  const delDate = order.delivery_date || 'Today';
  const rawTime = order.delivery_time_expected || order.order_time || '11:00 AM';
  const delTime = formatTo12Hour(rawTime) || rawTime;

  const confirmMsg = `Thank you so much for your recent order from Broomies! Your order number is (${order.order_number}).

We're thrilled to have the opportunity to serve you and hope you enjoy every delicious bite.

Order Details:
Item: ${itemDetails}
Total Amount: ₹${totalVal}
Advance Paid: ₹${advanceVal}
Remaining Balance: ₹${remainingVal}
Delivery Date: ${delDate}
Delivery Time: ${delTime}

If you have any queries or need further assistance, please feel free to get in touch with us at:
9266424088

If still query not solved call 9971860845

Best wishes,
The Broomies Team`;

  return (
    <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-md z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
      <div className="bg-[#0e111d] border border-indigo-900/80 rounded-3xl w-full max-w-2xl overflow-hidden shadow-2xl space-y-0 my-auto text-slate-100">
        
        {/* Modal Header */}
        <div className="p-4 sm:p-5 bg-[#12162a] border-b border-indigo-950 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-purple-600/20 border border-purple-500/40 flex items-center justify-center text-purple-400 font-extrabold text-base">
              #{order.order_number}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-extrabold text-white tracking-tight">
                  Order #{order.order_number} Details
                </h2>
                <span className="text-[10px] font-extrabold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-purple-950 text-purple-300 border border-purple-800/50">
                  {order.outlet}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Created: {new Date(order.created_at).toLocaleDateString()} {formatTo12Hour(order.created_at)}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                onClose();
                onEdit(order);
              }}
              className="px-3 py-1.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs shadow-lg shadow-purple-950/50 flex items-center gap-1.5 transition"
            >
              <Edit3 className="w-3.5 h-3.5" />
              Edit Order
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-6 space-y-5 max-h-[80vh] overflow-y-auto">
          
          {/* Delivery & Delay Analytics Banner */}
          <div className="p-4 rounded-2xl bg-[#090b16] border border-indigo-950 space-y-3">
            <div className="text-xs font-bold uppercase tracking-wider text-purple-400 flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-purple-400" />
              Delivery Time & Delay Tracker
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-xl bg-[#12162a] border border-slate-800/80 space-y-1">
                <span className="text-[10px] uppercase font-bold text-slate-400">Expected Delivery Time</span>
                <div className="text-sm font-extrabold text-slate-100 font-mono flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5 text-indigo-400" />
                  {timeInfo.expectedFormatted}
                </div>
                <div className="text-[10px] text-slate-400">Date: {order.delivery_date || order.order_date}</div>
              </div>

              <div className="p-3 rounded-xl bg-[#12162a] border border-slate-800/80 space-y-1">
                <span className="text-[10px] uppercase font-bold text-slate-400">Actual Delivery Time</span>
                <div className={`text-sm font-extrabold font-mono flex items-center gap-1 ${
                  order.status === 'delivered' ? 'text-emerald-400' : 'text-amber-400'
                }`}>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {timeInfo.actualFormatted}
                </div>
                <div className="pt-1 flex items-center justify-between text-[10px] text-slate-400">
                  <span>Status:</span>
                  <select
                    value={order.status}
                    onChange={(e) => updateOrderStatus(order.id, e.target.value as OrderStatus)}
                    className="bg-slate-900 border border-purple-500/50 text-purple-200 font-extrabold uppercase text-[10px] rounded px-1.5 py-0.5 focus:outline-none cursor-pointer"
                  >
                    <option value="pending" className="bg-slate-900 text-rose-300">Pending</option>
                    <option value="processing" className="bg-slate-900 text-amber-300">Processing</option>
                    <option value="out_for_delivery" className="bg-slate-900 text-blue-300">Out for Delivery</option>
                    <option value="delivered" className="bg-slate-900 text-emerald-300">
                      {String(order.delivery_type || '').toLowerCase().trim() === 'pickup' ? 'Pickup' : 'Delivered'}
                    </option>
                    <option value="on_hold" className="bg-slate-900 text-purple-300">On Hold</option>
                    <option value="cancelled" className="bg-slate-900 text-slate-400">Cancelled</option>
                    <option value="missed" className="bg-slate-900 text-red-400">Missed</option>
                  </select>
                </div>
              </div>

              <div className={`p-3 rounded-xl border space-y-1 ${
                timeInfo.delayMinutes > 0
                  ? 'bg-rose-950/40 border-rose-800/50 text-rose-300'
                  : 'bg-emerald-950/40 border-emerald-800/50 text-emerald-300'
              }`}>
                <span className="text-[10px] uppercase font-bold opacity-80">Total Delay Time</span>
                <div className="text-sm font-extrabold font-mono flex items-center gap-1">
                  {timeInfo.delayMinutes > 0 ? (
                    <>
                      <AlertTriangle className="w-4 h-4 text-rose-400 animate-pulse" />
                      <span>{timeInfo.delayText}</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4 text-emerald-400" />
                      <span>On Time (0 min)</span>
                    </>
                  )}
                </div>
                <div className="text-[10px] opacity-80">
                  {order.late_reason
                    ? `Reason: ${order.late_reason}`
                    : timeInfo.delayMinutes > 0
                    ? `${timeInfo.delayMinutes} mins delay`
                    : 'Delivered on schedule'}
                </div>
              </div>
            </div>
          </div>

          {/* Item & Pricing Section */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            
            {/* Item Details */}
            <div className="p-4 rounded-2xl bg-[#090b16] border border-indigo-950 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <ShoppingBag className="w-4 h-4 text-indigo-400" />
                Item & Order Info
              </div>

              <div className="space-y-2 text-xs">
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase">Item Name / Description</span>
                  <p className="text-sm font-extrabold text-white mt-0.5">{order.item_type}</p>
                </div>

                {order.name_on_cake && (
                  <div className="p-2.5 rounded-xl bg-pink-950/40 border border-pink-500/40">
                    <span className="text-pink-400 font-bold text-[10px] uppercase flex items-center gap-1">
                      <Cake className="w-3.5 h-3.5" /> Name on Cake (केक पर नाम):
                    </span>
                    <p className="text-sm font-black text-pink-200 mt-0.5 tracking-wide">
                      "{order.name_on_cake}"
                    </p>
                  </div>
                )}

                {order.icing_color && (
                  <div className="p-2.5 rounded-xl bg-purple-950/40 border border-purple-500/40">
                    <span className="text-purple-300 font-bold text-[10px] uppercase flex items-center gap-1">
                      <Sparkles className="w-3.5 h-3.5" /> Icing & Color:
                    </span>
                    <p className="text-sm font-bold text-purple-100 mt-0.5">
                      {order.icing_color}
                    </p>
                  </div>
                )}

                {(order.design_type || order.tier) && (
                  <div className="flex items-center gap-2 pt-1 border-t border-slate-800/60">
                    {order.design_type && (
                      <span className="text-[11px] px-2 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800/60 font-semibold uppercase">
                        Design: {order.design_type}
                      </span>
                    )}
                    {order.tier && (
                      <span className="text-[11px] px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-800/60 font-semibold">
                        {order.tier} Tier{Number(order.tier) > 1 ? 's' : ''}
                      </span>
                    )}
                  </div>
                )}

                <div className="flex justify-between py-1 border-t border-slate-800/60">
                  <span className="text-slate-400">Quantity / Weight:</span>
                  <strong className="text-white font-mono">{order.quantity}</strong>
                </div>

                <div className="flex justify-between py-1 border-t border-slate-800/60">
                  <span className="text-slate-400">Delivery Type:</span>
                  <strong className="text-purple-300 uppercase font-bold">{order.delivery_type}</strong>
                </div>

                {order.informed_by && (
                  <div className="flex justify-between py-1 border-t border-slate-800/60">
                    <span className="text-purple-400 font-semibold flex items-center gap-1">
                      <UserCheck className="w-3.5 h-3.5" /> Informed By (Staff):
                    </span>
                    <strong className="text-purple-200">{order.informed_by}</strong>
                  </div>
                )}

                {order.remarks && (
                  <div className="pt-1 border-t border-slate-800/60">
                    <span className="text-slate-400 text-[10px] uppercase block">Special Instructions / Remarks:</span>
                    <p className="text-slate-300 bg-slate-900/80 p-2 rounded-lg mt-1 italic text-[11px]">
                      "{order.remarks}"
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Payment Info */}
            <div className="p-4 rounded-2xl bg-[#090b16] border border-indigo-950 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <IndianRupee className="w-4 h-4 text-emerald-400" />
                Payment Breakup
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex justify-between py-1 border-b border-slate-800/60">
                  <span className="text-slate-400">Total Amount:</span>
                  <strong className="text-white font-mono text-sm">₹{totalVal.toLocaleString()}</strong>
                </div>

                <div className="flex justify-between py-1 border-b border-slate-800/60">
                  <span className="text-slate-400">Advance Paid:</span>
                  <strong className="text-emerald-400 font-mono">₹{advanceVal.toLocaleString()}</strong>
                </div>

                <div className="flex justify-between py-1 border-b border-slate-800/60">
                  <span className="text-slate-400">Remaining Balance:</span>
                  <strong className={`font-mono ${remainingVal > 0 ? 'text-rose-400 font-extrabold' : 'text-emerald-400'}`}>
                    ₹{remainingVal.toLocaleString()}
                  </strong>
                </div>

                <div className="flex justify-between py-1">
                  <span className="text-slate-400">Payment Mode:</span>
                  <span className="uppercase font-bold text-indigo-300 px-2 py-0.5 rounded bg-indigo-950/80 border border-indigo-800/50">
                    {order.payment_type}
                  </span>
                </div>

                {(order.advance_bill_number || (order as any).adv_bill) && (
                  <div className="flex justify-between py-1 border-t border-slate-800/60 text-amber-300">
                    <span>Adv. Bill No.:</span>
                    <strong className="font-mono bg-amber-950/60 px-2 py-0.5 rounded border border-amber-800/50">{order.advance_bill_number || (order as any).adv_bill}</strong>
                  </div>
                )}

                {(order.final_bill_number || (order as any).final_bill || (order as any).bill_number) && (
                  <div className="flex justify-between py-1 border-t border-slate-800/60 text-emerald-300">
                    <span>Final Bill No.:</span>
                    <strong className="font-mono bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-800/50">{order.final_bill_number || (order as any).final_bill || (order as any).bill_number}</strong>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Customer & Delivery Partner Details */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            
            {/* Customer Contact */}
            <div className="p-4 rounded-2xl bg-[#090b16] border border-indigo-950 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <User className="w-4 h-4 text-purple-400" />
                Customer Contact
              </div>

              <div className="space-y-2 text-xs">
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase">Customer Name</span>
                  <p className="text-sm font-extrabold text-white mt-0.5">{order.customer_name || 'Walk-in Customer'}</p>
                </div>

                <div className="flex items-center justify-between pt-2 border-t border-slate-800/60">
                  <div className="flex items-center gap-2 text-slate-300 font-mono text-xs">
                    <span className="flex items-center gap-1.5">
                      <Phone className="w-3.5 h-3.5 text-slate-500" />
                      {order.mobile_number}
                    </span>
                    {order.mobile_number && (
                      <button
                        type="button"
                        onClick={(e) => handleCopyText(order.mobile_number, 'phone', e)}
                        title="Copy Phone Number"
                        className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-purple-950/80 hover:bg-purple-900 text-purple-300 hover:text-white border border-purple-700/60 flex items-center gap-1 transition active:scale-95 cursor-pointer"
                      >
                        {copiedType === 'phone' ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-400" />
                            <span className="text-emerald-400 font-bold">Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3 text-purple-300" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  <a
                    href={formattedWhatsAppUrl(order.mobile_number, confirmMsg)}
                    target="_blank"
                    rel="noreferrer"
                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold flex items-center gap-1 transition"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    WhatsApp
                  </a>
                </div>

                <div className="pt-2 border-t border-slate-800/60">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400 text-[10px] uppercase flex items-center gap-1">
                      <MapPin className="w-3 h-3 text-slate-500" /> Delivery Address:
                    </span>
                    {(order.address || order.delivery_address) && (
                      <button
                        type="button"
                        onClick={(e) => handleCopyText(order.address || order.delivery_address || '', 'address', e)}
                        title="Copy Address"
                        className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-purple-950/80 hover:bg-purple-900 text-purple-300 hover:text-white border border-purple-700/60 flex items-center gap-1 transition active:scale-95 cursor-pointer"
                      >
                        {copiedType === 'address' ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-400" />
                            <span className="text-emerald-400 font-bold">Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3 text-purple-300" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                  <p className="text-slate-200 mt-1 font-medium bg-slate-950 p-2 rounded-xl text-[11px]">
                    {order.address || order.delivery_address || 'In-Store Pickup'}
                  </p>
                </div>
              </div>
            </div>

            {/* Delivery Partner Info */}
            <div className="p-4 rounded-2xl bg-[#090b16] border border-indigo-950 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Truck className="w-4 h-4 text-blue-400" />
                Assigned Delivery Partner
              </div>

              <div className="space-y-2 text-xs">
                <div className="p-3 rounded-xl bg-[#12162a] border border-indigo-900/60 flex items-center justify-between">
                  <div>
                    <span className="text-[10px] uppercase text-slate-400 block">
                      {order.status === 'delivered' ? 'Delivered By (Rider)' : 'Assigned Rider'}
                    </span>
                    <p className="text-sm font-extrabold text-purple-300 mt-0.5">
                      {getDeliveredByDisplayName(order) !== '—' && getDeliveredByDisplayName(order) !== 'Unassigned'
                        ? getDeliveredByDisplayName(order)
                        : (order.delivery_partner || 'Not Assigned Yet')}
                    </p>
                  </div>
                  {order.otp && (
                    <div className="text-right">
                      <span className="text-[10px] uppercase text-slate-400 block">Delivery OTP</span>
                      <span className="font-mono text-sm font-extrabold text-amber-400 bg-amber-950/80 px-2 py-0.5 rounded border border-amber-800/50">
                        {order.otp}
                      </span>
                    </div>
                  )}
                </div>

                {order.item_image_url && !order.item_image_url.startsWith('[') && (
                  <div className="pt-2 border-t border-slate-800/60">
                    <span className="text-slate-400 text-[10px] uppercase block mb-1">
                      Cake Reference Photo:
                    </span>
                    <div className="rounded-xl overflow-hidden border border-purple-500/40 h-36 bg-black/50 flex items-center justify-center relative">
                      {!itemImgError ? (
                        <img
                          src={order.item_image_url}
                          alt="Cake Reference"
                          referrerPolicy="no-referrer"
                          onError={() => setItemImgError(true)}
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-1 text-slate-400 text-[11px]">
                          <ImageOff className="w-5 h-5" />
                          <button
                            type="button"
                            onClick={() => setItemImgError(false)}
                            className="text-purple-300 underline font-bold cursor-pointer"
                          >
                            Retry Image
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {order.delivery_photo_url && !order.delivery_photo_url.startsWith('[') && (
                  <div className="pt-2 border-t border-slate-800/60">
                    <span className="text-slate-400 text-[10px] uppercase block mb-1">
                      Delivery Proof Photo:
                    </span>
                    <div className="rounded-xl overflow-hidden border border-emerald-500/50 h-32 bg-black/50 flex items-center justify-center relative">
                      {!deliveryImgError ? (
                        <img
                          src={order.delivery_photo_url}
                          alt="Delivery Proof"
                          referrerPolicy="no-referrer"
                          onError={() => setDeliveryImgError(true)}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-1 text-slate-400 text-[11px]">
                          <ImageOff className="w-5 h-5" />
                          <button
                            type="button"
                            onClick={() => setDeliveryImgError(false)}
                            className="text-emerald-300 underline font-bold cursor-pointer"
                          >
                            Retry Image
                          </button>
                        </div>
                      )}
                      {!deliveryImgError && (
                        <div className="absolute top-2 right-2 bg-emerald-500 text-slate-950 text-[10px] font-extrabold px-2 py-0.5 rounded-full">
                          Verified
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

          </div>

          {/* Customer Cake Photo Satisfaction Section */}
          <div onPaste={handleCertPaste} className="p-4 rounded-2xl bg-[#090b16] border border-indigo-950 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Customer Cake Photo Satisfaction
              </div>
              {order.customer_satisfaction && (
                <button
                  type="button"
                  onClick={() => {
                    setChangesNote('');
                    updateOrder(order.id, {
                      customer_satisfaction: null,
                      customer_satisfaction_note: '',
                      customer_satisfaction_screenshot: '',
                      customer_satisfaction_at: null,
                      customer_satisfaction_by: null
                    });
                  }}
                  className="text-[11px] font-bold text-slate-400 hover:text-white cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  updateOrder(order.id, {
                    customer_satisfaction: 'satisfied',
                    customer_satisfaction_note: '',
                    customer_satisfaction_at: new Date().toISOString(),
                    customer_satisfaction_by: session?.name || 'Staff'
                  });
                  setChangesNote('');
                  showNotification(`✅ Order #${order.order_number} marked: Customer Satisfied`);
                }}
                className={`py-2 px-3 rounded-xl text-xs font-black border flex items-center justify-center gap-2 transition cursor-pointer ${
                  order.customer_satisfaction === 'satisfied'
                    ? 'bg-emerald-600 text-white border-emerald-400'
                    : 'bg-emerald-950/50 hover:bg-emerald-950 text-emerald-300 border-emerald-500/40'
                }`}
              >
                <ThumbsUp className="w-4 h-4" />
                <span>{order.customer_satisfaction === 'satisfied' ? '✓ Satisfied with Cake' : 'Satisfied'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  updateOrder(order.id, {
                    customer_satisfaction: 'changes_requested',
                    customer_satisfaction_note: changesNote.trim(),
                    customer_satisfaction_at: new Date().toISOString(),
                    customer_satisfaction_by: session?.name || 'Staff'
                  });
                  showNotification(`⚠️ Order #${order.order_number} marked: Wants Some Changes`);
                }}
                className={`py-2 px-3 rounded-xl text-xs font-black border flex items-center justify-center gap-2 transition cursor-pointer ${
                  order.customer_satisfaction === 'changes_requested'
                    ? 'bg-amber-500 text-slate-950 border-amber-300'
                    : 'bg-amber-950/50 hover:bg-amber-950 text-amber-300 border-amber-500/40'
                }`}
              >
                <MessageSquareWarning className="w-4 h-4" />
                <span>{order.customer_satisfaction === 'changes_requested' ? '⚠ Wants Some Changes' : 'Wants Some Changes'}</span>
              </button>
            </div>

            {order.customer_satisfaction === 'satisfied' && (
              <div
                tabIndex={0}
                onPaste={handleCertPaste}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const f = e.dataTransfer?.files?.[0];
                  if (f && f.type.startsWith('image/')) handleAttachCertFile(f);
                }}
                className="rounded-xl border border-dashed border-emerald-500/50 bg-[#071813]/90 p-3 focus:outline-none focus:ring-2 focus:ring-emerald-400/70"
              >
                <input
                  ref={certInputRef}
                  type="file"
                  accept="image/*"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleAttachCertFile(f);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                {certScreenshot ? (
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                    <img
                      src={certScreenshot}
                      alt="Certified Screenshot"
                      referrerPolicy="no-referrer"
                      className="w-20 h-20 rounded-xl object-cover border border-emerald-400/60 bg-black shrink-0"
                    />
                    <div className="flex-1 space-y-1.5">
                      <div className="text-xs font-black text-emerald-300">
                        ✓ Certified Screenshot Attached
                      </div>
                      <div className="text-[11px] text-emerald-200/70">
                        Press <span className="font-mono font-bold text-emerald-200">Ctrl+V</span> to replace or select a new file
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => certInputRef.current?.click()}
                          className="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Upload className="w-3 h-3" />
                          <span>Select</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => updateOrder(order.id, { customer_satisfaction_screenshot: '' })}
                          className="px-2.5 py-1 rounded-lg bg-rose-950/80 hover:bg-rose-900 border border-rose-500/40 text-rose-300 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Remove</span>
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <ClipboardPaste className="w-4 h-4 text-emerald-400 shrink-0" />
                      <div>
                        <div className="text-xs font-extrabold text-emerald-200">
                          {isUploadingCert ? 'Attaching screenshot...' : 'Attach Certified Screenshot'}
                        </div>
                        <div className="text-[11px] text-emerald-300/75">
                          Click here & press <span className="font-mono font-bold text-emerald-200">Ctrl+V</span> to paste or select
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={isUploadingCert}
                      onClick={() => certInputRef.current?.click()}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Select</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {order.customer_satisfaction === 'changes_requested' && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={changesNote}
                  onChange={(e) => setChangesNote(e.target.value)}
                  placeholder="Enter requested cake changes..."
                  className="flex-1 bg-[#12162a] border border-amber-500/50 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-amber-400"
                />
                <button
                  type="button"
                  onClick={() => {
                    updateOrder(order.id, {
                      customer_satisfaction: 'changes_requested',
                      customer_satisfaction_note: changesNote.trim(),
                      customer_satisfaction_at: new Date().toISOString(),
                      customer_satisfaction_by: session?.name || 'Staff'
                    });
                    showNotification(`📝 Saved change note for Order #${order.order_number}`);
                  }}
                  className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black cursor-pointer"
                >
                  Save Note
                </button>
              </div>
            )}
          </div>

        </div>

        {/* Modal Footer */}
        <div className="p-4 bg-[#12162a] border-t border-indigo-950 flex flex-wrap items-center justify-between gap-3">
          {onPrintThermal && (
            <button
              onClick={() => {
                onClose();
                onPrintThermal(order);
              }}
              className="px-4 py-2 rounded-xl bg-indigo-950 hover:bg-indigo-900 text-indigo-300 hover:text-white border border-indigo-800/60 font-bold text-xs flex items-center gap-2 transition"
            >
              <Printer className="w-4 h-4 text-purple-400" />
              Thermal Print Receipt
            </button>
          )}

          <div className="flex items-center gap-2.5 ml-auto">
            <button
              onClick={() => {
                onClose();
                onEdit(order);
              }}
              className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs shadow-lg shadow-purple-950/50 flex items-center gap-1.5 transition"
            >
              <Edit3 className="w-4 h-4" />
              Edit Data
            </button>
            <button
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition"
            >
              Close
            </button>
          </div>
        </div>

      </div>
    </div>
  );
};
