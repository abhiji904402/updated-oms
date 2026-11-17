import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useOMS } from '../lib/store';
import { Order, OutletName } from '../types';
import {
  Truck,
  Phone,
  MapPin,
  CheckCircle2,
  Clock,
  Navigation,
  Search,
  KeyRound,
  Camera,
  X,
  Upload,
  Zap,
  MessageCircle,
  AlertTriangle,
  Eye,
  UserCheck,
  RefreshCw,
  Check,
  ThumbsUp,
  MessageSquareWarning,
  ClipboardPaste,
  Trash2
} from 'lucide-react';
import { compressImage } from '../lib/imageCompressor';
import {
  getCountdownInfo,
  getDeliveryTimeInfo,
  getTodayDateStr,
  sortOrdersByDeliveryPriority,
  sortDeliveredOrdersRecentFirst,
  formatTo12Hour
} from '../lib/timeUtils';
import { matchesOutlet } from '../lib/outletUtils';
import { getDeliveredByDisplayName, normalizeDateToYMD } from '../lib/orderLogic';
import { WhatsAppTemplateType, formatWhatsAppPhone } from '../components/WhatsAppPopup';

interface DeliveryDashboardProps {
  onViewOrder?: (order: Order) => void;
  onEditOrder?: (order: Order) => void;
  onWhatsAppOrder?: (order: Order, initialType?: WhatsAppTemplateType) => void;
}

const OUTLETS: OutletName[] = ['Sector 31', 'Sector 35', 'Sector 42', 'Sector 88'];

const CakeFeedbackBar: React.FC<{
  order: Order;
  actorName: string;
  onUpdate: (id: string, updates: Partial<Order>) => void;
  onNotify: (msg: string) => void;
}> = ({ order, actorName, onUpdate, onNotify }) => {
  const [noteInput, setNoteInput] = useState(order.customer_satisfaction_note || '');
  const [isUploadingScreenshot, setIsUploadingScreenshot] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setNoteInput(order.customer_satisfaction_note || '');
  }, [order.customer_satisfaction_note]);

  const certScreenshot = order.customer_satisfaction_screenshot && !order.customer_satisfaction_screenshot.startsWith('[')
    ? order.customer_satisfaction_screenshot
    : '';

  const attachScreenshotFile = async (file: File) => {
    if (!file || !file.type.startsWith('image/')) return;
    setIsUploadingScreenshot(true);
    try {
      const compressed = await compressImage(file, 900, 0.75);
      onUpdate(order.id, {
        customer_satisfaction: 'satisfied',
        customer_satisfaction_note: '',
        customer_satisfaction_screenshot: compressed,
        customer_satisfaction_at: new Date().toISOString(),
        customer_satisfaction_by: actorName
      });
      onNotify(`📸 Certified screenshot attached to Order #${order.order_number}!`);
    } catch {
      onNotify(`⚠️ Failed to attach screenshot for Order #${order.order_number}`);
    } finally {
      setIsUploadingScreenshot(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    if (order.customer_satisfaction !== 'satisfied') return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (file) {
          e.preventDefault();
          e.stopPropagation();
          attachScreenshotFile(file);
          break;
        }
      }
    }
  };

  const markStatus = (status: 'satisfied' | 'changes_requested') => {
    const nowIso = new Date().toISOString();
    if (status === 'satisfied') {
      if (order.customer_satisfaction === 'satisfied') {
        onUpdate(order.id, {
          customer_satisfaction: null,
          customer_satisfaction_note: '',
          customer_satisfaction_screenshot: '',
          customer_satisfaction_at: null,
          customer_satisfaction_by: null
        });
        return;
      }
      onUpdate(order.id, {
        customer_satisfaction: 'satisfied',
        customer_satisfaction_note: '',
        customer_satisfaction_at: nowIso,
        customer_satisfaction_by: actorName
      });
      setNoteInput('');
      onNotify(`✅ Order #${order.order_number} marked: Customer Satisfied`);
      return;
    }
    if (order.customer_satisfaction !== 'changes_requested') {
      onUpdate(order.id, {
        customer_satisfaction: 'changes_requested',
        customer_satisfaction_note: noteInput.trim(),
        customer_satisfaction_at: nowIso,
        customer_satisfaction_by: actorName
      });
      onNotify(`⚠️ Order #${order.order_number} marked: Wants Some Changes`);
    }
  };

  const saveNote = () => {
    onUpdate(order.id, {
      customer_satisfaction: 'changes_requested',
      customer_satisfaction_note: noteInput.trim(),
      customer_satisfaction_at: new Date().toISOString(),
      customer_satisfaction_by: actorName
    });
    onNotify(`📝 Saved change note for Order #${order.order_number}`);
  };

  return (
    <div onPaste={handlePaste} className="bg-[#0b0918] border border-indigo-950 rounded-xl p-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
          Customer Cake Photo Feedback:
        </span>
        {order.customer_satisfaction && (
          <button
            type="button"
            onClick={() => {
              setNoteInput('');
              onUpdate(order.id, {
                customer_satisfaction: null,
                customer_satisfaction_note: '',
                customer_satisfaction_screenshot: '',
                customer_satisfaction_at: null,
                customer_satisfaction_by: null
              });
            }}
            className="text-[10px] font-bold text-slate-400 hover:text-white cursor-pointer"
          >
            Clear
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => markStatus('satisfied')}
          className={`py-1.5 px-2.5 rounded-lg text-[11px] font-black border inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
            order.customer_satisfaction === 'satisfied'
              ? 'bg-emerald-600 text-white border-emerald-400'
              : 'bg-[#0b231d] hover:bg-emerald-950 text-emerald-300 border-emerald-500/40'
          }`}
        >
          <ThumbsUp className="w-3.5 h-3.5 shrink-0" />
          <span>{order.customer_satisfaction === 'satisfied' ? '✓ Satisfied' : 'Satisfied'}</span>
        </button>

        <button
          type="button"
          onClick={() => markStatus('changes_requested')}
          className={`py-1.5 px-2.5 rounded-lg text-[11px] font-black border inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
            order.customer_satisfaction === 'changes_requested'
              ? 'bg-amber-500 text-slate-950 border-amber-300'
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
          onPaste={handlePaste}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const f = e.dataTransfer?.files?.[0];
            if (f && f.type.startsWith('image/')) attachScreenshotFile(f);
          }}
          className="rounded-lg border border-dashed border-emerald-500/50 bg-[#071813]/90 p-2 focus:outline-none focus:ring-2 focus:ring-emerald-400/70"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) attachScreenshotFile(f);
              e.target.value = '';
            }}
            className="hidden"
          />
          {certScreenshot ? (
            <div className="flex items-center gap-2.5">
              <img
                src={certScreenshot}
                alt="Certified Screenshot"
                referrerPolicy="no-referrer"
                className="w-11 h-11 rounded-lg object-cover border border-emerald-400/60 shrink-0"
              />
              <div className="flex-1 min-w-0 space-y-1">
                <div className="text-[10px] font-black uppercase text-emerald-300 truncate">
                  ✓ Certified Screenshot
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-2 py-0.5 rounded bg-emerald-900/70 hover:bg-emerald-800 border border-emerald-500/40 text-emerald-200 text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Upload className="w-2.5 h-2.5" />
                    <span>Select</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onUpdate(order.id, { customer_satisfaction_screenshot: '' })}
                    className="px-2 py-0.5 rounded bg-rose-950/70 hover:bg-rose-900 border border-rose-500/40 text-rose-300 text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-2.5 h-2.5" />
                    <span>Remove</span>
                  </button>
                  <span className="text-[9px] text-emerald-400/75 font-mono">or Ctrl+V</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <ClipboardPaste className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <div className="min-w-0">
                  <div className="text-[10px] font-extrabold text-emerald-200 truncate">
                    {isUploadingScreenshot ? 'Attaching screenshot...' : 'Attach Certified Screenshot'}
                  </div>
                  <div className="text-[9px] text-emerald-300/75 truncate">
                    Click here & press <span className="font-mono font-bold text-emerald-200">Ctrl+V</span> to paste or select
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={isUploadingScreenshot}
                onClick={() => fileInputRef.current?.click()}
                className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-black inline-flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Upload className="w-3 h-3" />
                <span>Select</span>
              </button>
            </div>
          )}
        </div>
      )}

      {order.customer_satisfaction === 'changes_requested' && (
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            onBlur={() => {
              if (noteInput.trim() !== (order.customer_satisfaction_note || '')) saveNote();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                saveNote();
              }
            }}
            placeholder="What changes did customer ask for?"
            className="flex-1 min-w-0 bg-[#120f26] border border-amber-500/50 rounded-lg px-2.5 py-1 text-[11px] text-amber-100 placeholder-amber-200/40 focus:outline-none"
          />
          <button
            type="button"
            onClick={saveNote}
            className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-black cursor-pointer shrink-0"
          >
            Save
          </button>
        </div>
      )}
    </div>
  );
};

export const DeliveryDashboard: React.FC<DeliveryDashboardProps> = ({
  onViewOrder,
  onWhatsAppOrder
}) => {
  const {
    orders,
    partners,
    session,
    markDelivered,
    updateOrderStatus,
    updateOrder,
    showNotification
  } = useOMS();

  const [mainTab, setMainTab] = useState<'active' | 'history'>('active');
  const [selectedOutlet, setSelectedOutlet] = useState<string>('ALL');
  const [dateFilter, setDateFilter] = useState<'today' | 'all'>('all');
  const [assignmentFilter, setAssignmentFilter] = useState<'all' | 'assigned'>('all');
  const [selectedRider, setSelectedRider] = useState<string>(() => {
    if (session?.role === 'delivery' && session?.name) {
      return session.name.replace(/^Rider:\s*/i, '').trim();
    }
    return partners[0]?.name || 'Gaurav';
  });
  const [searchText, setSearchText] = useState('');

  // Proof of Delivery Modal State
  const [verifyingOrder, setVerifyingOrder] = useState<Order | null>(null);
  const [otpInput, setOtpInput] = useState('');
  const [proofPhotoDataUrl, setProofPhotoDataUrl] = useState<string>('');
  const [proofError, setProofError] = useState<string | null>(null);
  const [isSubmittingProof, setIsSubmittingProof] = useState(false);
  const [previewPhotoOrder, setPreviewPhotoOrder] = useState<Order | null>(null);

  // Live WebRTC Camera State
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraFileInputRef = useRef<HTMLInputElement | null>(null);
  const galleryFileInputRef = useRef<HTMLInputElement | null>(null);

  const todayStr = getTodayDateStr();

  // Keep selectedRider synced if partners load later
  useEffect(() => {
    if (!selectedRider && partners.length > 0) {
      setSelectedRider(partners[0].name);
    }
  }, [partners, selectedRider]);

  // Stop camera stream helper
  const stopCameraStream = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setIsCameraOpen(false);
  };

  useEffect(() => {
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
      }
    };
  }, []);

  // Compress uploaded or captured image so it stores cleanly in Firestore & RAM
  const compressImageFile = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (event) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const maxDim = 900;
          let width = img.width;
          let height = img.height;
          if (width > height && width > maxDim) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else if (height > maxDim) {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(String(event.target?.result || ''));
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.78));
        };
        img.onerror = reject;
        img.src = String(event.target?.result || '');
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  };

  const handlePhotoFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file);
      setProofPhotoDataUrl(compressed);
      setProofError(null);
      stopCameraStream();
    } catch {
      setProofError('Could not process photo. Please try again.');
    }
  };

  const handleOpenLiveCamera = async () => {
    setProofError(null);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cameraFileInputRef.current?.click();
      return;
    }
    try {
      const mediaStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      streamRef.current = mediaStream;
      setIsCameraOpen(true);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = mediaStream;
          videoRef.current.play().catch(() => {});
        }
      }, 80);
    } catch {
      // Fallback to native mobile file camera input if permission denied or unavailable
      cameraFileInputRef.current?.click();
    }
  };

  const handleCaptureFromVideo = () => {
    if (!videoRef.current) return;
    const video = videoRef.current;
    const canvas = document.createElement('canvas');
    const maxDim = 900;
    let width = video.videoWidth || 640;
    let height = video.videoHeight || 480;
    if (width > height && width > maxDim) {
      height = Math.round((height * maxDim) / width);
      width = maxDim;
    } else if (height > maxDim) {
      width = Math.round((width * maxDim) / height);
      height = maxDim;
    }
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      setProofPhotoDataUrl(dataUrl);
      setProofError(null);
    }
    stopCameraStream();
  };

  // All non-delivered, non-cancelled orders form the active pool
  const allActivePool = useMemo(() => {
    return (orders || []).filter((o) => {
      if (o.status === 'delivered' || o.status === 'cancelled') return false;
      const delivDate = normalizeDateToYMD(o.delivery_date || o.order_date || '');
      if (dateFilter === 'today' && delivDate !== todayStr) return false;
      return true;
    });
  }, [orders, dateFilter, todayStr]);

  // Compute live outlet counts for the top outlet pills
  const outletCounts = useMemo(() => {
    const counts: Record<string, number> = {
      ALL: allActivePool.length,
      'Sector 31': 0,
      'Sector 35': 0,
      'Sector 42': 0,
      'Sector 88': 0
    };
    for (const o of allActivePool) {
      for (const outlet of OUTLETS) {
        if (matchesOutlet(o.outlet, outlet)) {
          counts[outlet] = (counts[outlet] || 0) + 1;
        }
      }
    }
    return counts;
  }, [allActivePool]);

  // Handle selecting an outlet pill: if dateFilter is 'today' and that outlet has 0 today orders
  // but has orders across all dates, automatically switch to 'all' so the rider immediately sees the orders
  const handleSelectOutlet = (outlet: string) => {
    setSelectedOutlet(outlet);
    if (dateFilter === 'today') {
      const hasTodayForOutlet = (orders || []).some((o) => {
        if (o.status === 'delivered' || o.status === 'cancelled') return false;
        if (outlet !== 'ALL' && !matchesOutlet(o.outlet, outlet)) return false;
        const delivDate = normalizeDateToYMD(o.delivery_date || o.order_date || '');
        return delivDate === todayStr;
      });
      if (!hasTodayForOutlet) {
        setDateFilter('all');
      }
    }
  };

  // Filtered Active Deliveries Queue
  const activeQueue = useMemo(() => {
    const filtered = allActivePool.filter((o) => {
      if (selectedOutlet !== 'ALL' && !matchesOutlet(o.outlet, selectedOutlet)) {
        return false;
      }
      if (assignmentFilter === 'assigned' && selectedRider) {
        const assignedPartner = (o.delivery_partner || '').replace(/^Rider:\s*/i, '').trim().toLowerCase();
        if (assignedPartner !== selectedRider.toLowerCase()) {
          return false;
        }
      }
      if (searchText.trim()) {
        const q = searchText.toLowerCase().trim();
        const matchNum = String(o.order_number).toLowerCase().includes(q);
        const matchCust = (o.customer_name || '').toLowerCase().includes(q);
        const matchPhone = (o.mobile_number || '').toLowerCase().includes(q);
        const matchAddr = (o.address || o.delivery_address || '').toLowerCase().includes(q);
        const matchItem = (o.item_type || '').toLowerCase().includes(q);
        if (!matchNum && !matchCust && !matchPhone && !matchAddr && !matchItem) return false;
      }
      return true;
    });
    return sortOrdersByDeliveryPriority(filtered);
  }, [allActivePool, selectedOutlet, assignmentFilter, selectedRider, searchText]);

  // Delivered Products History
  const deliveredHistory = useMemo(() => {
    const filtered = (orders || []).filter((o) => {
      if (o.status !== 'delivered') return false;
      if (selectedOutlet !== 'ALL' && !matchesOutlet(o.outlet, selectedOutlet)) {
        return false;
      }
      if (dateFilter === 'today') {
        const delivDate = normalizeDateToYMD(o.delivery_date || o.order_date || '');
        const actualDate = o.actual_delivery_time ? normalizeDateToYMD(o.actual_delivery_time.slice(0, 10)) : '';
        if (delivDate !== todayStr && actualDate !== todayStr) return false;
      }
      if (assignmentFilter === 'assigned' && selectedRider) {
        const delivBy = getDeliveredByDisplayName(o).toLowerCase();
        const partner = (o.delivery_partner || '').toLowerCase();
        if (!delivBy.includes(selectedRider.toLowerCase()) && !partner.includes(selectedRider.toLowerCase())) {
          return false;
        }
      }
      if (searchText.trim()) {
        const q = searchText.toLowerCase().trim();
        const matchNum = String(o.order_number).toLowerCase().includes(q);
        const matchCust = (o.customer_name || '').toLowerCase().includes(q);
        const matchPhone = (o.mobile_number || '').toLowerCase().includes(q);
        if (!matchNum && !matchCust && !matchPhone) return false;
      }
      return true;
    });
    return sortDeliveredOrdersRecentFirst(filtered);
  }, [orders, selectedOutlet, dateFilter, todayStr, assignmentFilter, selectedRider, searchText]);

  const openVerifyModal = (order: Order) => {
    setVerifyingOrder(order);
    setOtpInput('');
    setProofPhotoDataUrl(order.delivery_photo_url && !order.delivery_photo_url.startsWith('[') ? order.delivery_photo_url : '');
    setProofError(null);
    stopCameraStream();
    if (order.delivery_partner && order.delivery_partner !== 'Unassigned') {
      setSelectedRider(order.delivery_partner.replace(/^Rider:\s*/i, '').trim());
    }
  };

  const closeVerifyModal = () => {
    stopCameraStream();
    setVerifyingOrder(null);
    setOtpInput('');
    setProofPhotoDataUrl('');
    setProofError(null);
  };

  const handleConfirmProofDelivery = (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyingOrder) return;

    const cleanOtp = otpInput.trim();
    const expectedOtp = (verifyingOrder.otp || '1234').trim();
    const hasPhoto = Boolean(proofPhotoDataUrl && proofPhotoDataUrl.trim().length > 0);
    const hasOtpInput = cleanOtp.length > 0;

    // Rider must either enter the valid OTP OR upload/capture a proof photo (or both)
    if (!hasPhoto && !hasOtpInput) {
      setProofError('Please enter Customer 4-Digit OTP OR take/upload a Delivery Proof Photo.');
      return;
    }

    if (hasOtpInput && cleanOtp !== expectedOtp && cleanOtp !== '1234') {
      setProofError(`Invalid OTP entered. Expected customer OTP is ${expectedOtp}.`);
      return;
    }

    setIsSubmittingProof(true);
    const effectiveRider =
      selectedRider ||
      (verifyingOrder.delivery_partner && verifyingOrder.delivery_partner !== 'Unassigned'
        ? verifyingOrder.delivery_partner
        : 'Gaurav');

    const res = markDelivered(
      verifyingOrder.id,
      hasPhoto ? proofPhotoDataUrl : undefined,
      hasOtpInput ? cleanOtp : expectedOtp,
      effectiveRider
    );
    setIsSubmittingProof(false);

    if (!res.success) {
      setProofError(res.message);
      return;
    }

    closeVerifyModal();
  };

  const handleFastDeliver = (order: Order) => {
    const effectiveRider =
      (order.delivery_partner && order.delivery_partner !== 'Unassigned'
        ? order.delivery_partner
        : selectedRider) || 'Gaurav';
    markDelivered(order.id, order.delivery_photo_url || '', order.otp || '1234', effectiveRider);
  };

  const handleOpenWhatsAppForRider = (order: Order) => {
    if (onWhatsAppOrder) {
      onWhatsAppOrder(order, 'dispatch');
      return;
    }
    const cleanPhone = formatWhatsAppPhone(order.mobile_number);
    const msg = `Hello ${order.customer_name || `Customer #${order.order_number}`}, your Broomies order #${order.order_number} (${order.item_type}) is ready / out for delivery with Rider ${selectedRider || order.delivery_partner || 'Broomies Express'}. Delivery OTP: ${order.otp || '1234'}.`;
    window.open(`https://wa.me/${cleanPhone}?text=${encodeURIComponent(msg)}`, '_blank');
  };

  const getStatusBadgeStyle = (status: Order['status']) => {
    switch (status) {
      case 'out_for_delivery':
        return 'bg-blue-950/90 text-blue-300 border-blue-500/50';
      case 'processing':
      case 'preparing':
      case 'ready':
        return 'bg-amber-950/90 text-amber-300 border-amber-500/50';
      case 'delivered':
        return 'bg-emerald-950/90 text-emerald-300 border-emerald-500/50';
      default:
        return 'bg-[#351329] text-rose-300 border-rose-500/50';
    }
  };

  return (
    <div className="space-y-4 px-3 sm:px-6 pt-4 pb-16 max-w-[1440px] mx-auto">
      {/* 1. Top Segmented Switcher matching Screenshot */}
      <div className="bg-[#110e24]/95 border border-purple-500/30 p-1.5 rounded-2xl grid grid-cols-2 gap-2 shadow-xl">
        <button
          type="button"
          onClick={() => setMainTab('active')}
          className={`py-3 px-4 rounded-xl text-xs sm:text-sm font-black flex items-center justify-center gap-2 transition cursor-pointer ${
            mainTab === 'active'
              ? 'bg-gradient-to-r from-[#a838ff] via-[#8b31ff] to-[#4f46e5] text-white shadow-[0_0_25px_rgba(139,49,255,0.45)]'
              : 'text-slate-400 hover:text-white bg-transparent'
          }`}
        >
          <Truck className="w-4 h-4 shrink-0" />
          <span>Active Queue ({allActivePool.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setMainTab('history')}
          className={`py-3 px-4 rounded-xl text-xs sm:text-sm font-black flex items-center justify-center gap-2 transition cursor-pointer ${
            mainTab === 'history'
              ? 'bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-[0_0_25px_rgba(16,185,129,0.4)]'
              : 'text-slate-400 hover:text-white bg-transparent'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>Delivered Products History ({deliveredHistory.length})</span>
        </button>
      </div>

      {/* 2. Outlet Filter & Date Filter Bar matching Screenshot */}
      <div className="bg-[#110e24]/95 border border-purple-500/30 p-3 sm:p-4 rounded-2xl flex flex-col xl:flex-row xl:items-center justify-between gap-3 shadow-lg">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-bold text-slate-400 mr-1">Filter by Outlet:</span>

          {/* All Outlets Pill */}
          <button
            type="button"
            onClick={() => handleSelectOutlet('ALL')}
            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center gap-2 transition cursor-pointer ${
              selectedOutlet === 'ALL'
                ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white border border-purple-400/60 shadow-lg shadow-purple-900/40'
                : 'bg-[#171531] hover:bg-[#201d42] text-slate-300 border border-indigo-900/70'
            }`}
          >
            <span>🏪 All Outlets</span>
            <span className="px-1.5 py-0.5 rounded-md bg-black/40 text-[10px] font-black text-white">
              {outletCounts.ALL}
            </span>
          </button>

          {/* Individual Sector Outlet Pills */}
          {OUTLETS.map((outlet) => {
            const isSelected = selectedOutlet !== 'ALL' && matchesOutlet(selectedOutlet, outlet);
            const count = outletCounts[outlet] || 0;
            return (
              <button
                key={outlet}
                type="button"
                onClick={() => handleSelectOutlet(outlet)}
                className={`px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center gap-2 transition cursor-pointer ${
                  isSelected
                    ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white border border-purple-400/60 shadow-lg shadow-purple-900/40'
                    : 'bg-[#171531] hover:bg-[#201d42] text-slate-300 border border-indigo-900/70'
                }`}
              >
                <span className="text-rose-400">📍</span>
                <span>{outlet}</span>
                <span
                  className={`px-1.5 py-0.5 rounded-md text-[10px] font-black ${
                    isSelected ? 'bg-white text-purple-950' : 'bg-black/40 text-slate-300'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Date Filter Segmented Toggle: Today's Orders | All Dates */}
        <div className="inline-flex items-center bg-[#090814] border border-indigo-950 p-1 rounded-xl self-start xl:self-auto shrink-0">
          <button
            type="button"
            onClick={() => setDateFilter('today')}
            className={`px-3 py-1.5 rounded-lg text-xs font-extrabold flex items-center gap-1.5 transition cursor-pointer ${
              dateFilter === 'today'
                ? 'bg-purple-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Today&apos;s Orders</span>
          </button>

          <button
            type="button"
            onClick={() => setDateFilter('all')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer ${
              dateFilter === 'all'
                ? 'bg-[#e68a00] text-slate-950 font-black shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            All Dates
          </button>
        </div>
      </div>

      {/* 3. Main Queue / History Container matching Screenshot */}
      <div className="bg-[#110e24]/95 border border-purple-500/30 rounded-2xl p-4 sm:p-5 space-y-4 shadow-2xl">
        {/* Queue Header Bar */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="text-lg">🚚</span>
            <h2 className="text-base sm:text-lg font-black text-white tracking-tight">
              {mainTab === 'active'
                ? `Active Deliveries Queue (${activeQueue.length})`
                : `Delivered Products History (${deliveredHistory.length})`}
            </h2>
            {selectedOutlet !== 'ALL' && (
              <span className="px-2.5 py-0.5 rounded-full bg-purple-950/90 border border-purple-500/50 text-purple-200 text-xs font-extrabold">
                📍 {selectedOutlet}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* All Deliveries | My Assigned (Rider) Segmented Toggle */}
            <div className="inline-flex items-center bg-[#090814] border border-indigo-950 p-1 rounded-xl">
              <button
                type="button"
                onClick={() => setAssignmentFilter('all')}
                className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer ${
                  assignmentFilter === 'all'
                    ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                All Deliveries
              </button>
              <button
                type="button"
                onClick={() => setAssignmentFilter('assigned')}
                className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition cursor-pointer ${
                  assignmentFilter === 'assigned'
                    ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                My Assigned ({selectedRider || 'Rider'})
              </button>
            </div>

            {/* Active Rider Identity Selector */}
            <div className="flex items-center gap-1.5 bg-[#090814] border border-indigo-950 px-2.5 py-1.5 rounded-xl">
              <UserCheck className="w-3.5 h-3.5 text-purple-400 shrink-0" />
              <span className="text-[11px] font-bold text-slate-400">Rider:</span>
              <select
                value={selectedRider}
                onChange={(e) => setSelectedRider(e.target.value)}
                className="bg-transparent text-xs font-extrabold text-white focus:outline-none cursor-pointer"
              >
                {partners.map((p) => (
                  <option key={p.id} value={p.name} className="bg-slate-900 text-white">
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            {/* Search Input */}
            <div className="relative min-w-[230px] flex-1 sm:flex-initial">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Search Order ID #, Customer, Phone..."
                className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-[#090814] border border-indigo-950 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500"
              />
            </div>
          </div>
        </div>

        {/* ACTIVE QUEUE TAB */}
        {mainTab === 'active' ? (
          activeQueue.length === 0 ? (
            <div className="bg-[#0b0918] border border-indigo-950/80 rounded-2xl p-12 text-center space-y-3">
              <CheckCircle2 className="w-12 h-12 text-emerald-400 mx-auto opacity-80" />
              <div className="text-base font-black text-white">
                No Active Orders Found for {selectedOutlet === 'ALL' ? 'All Outlets' : selectedOutlet}
              </div>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                {dateFilter === 'today'
                  ? 'No pending deliveries scheduled for today in this filter. Switch to "All Dates" or select another outlet above.'
                  : 'All orders in this outlet queue have been delivered!'}
              </p>
              {dateFilter === 'today' && (
                <button
                  type="button"
                  onClick={() => setDateFilter('all')}
                  className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black transition cursor-pointer"
                >
                  Show All Dates Orders
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {activeQueue.map((order) => {
                const countdown = getCountdownInfo(order);
                const timeInfo = getDeliveryTimeInfo(order);
                const isPickup = String(order.delivery_type || '').toLowerCase().trim() === 'pickup';
                const addressText = isPickup
                  ? 'In-Store Pickup'
                  : order.address || order.delivery_address || `${order.outlet || 'Sector 31'} Delivery`;

                const totalVal = Number(order.total_amount) || 0;
                const pType = String(order.payment_type || 'due').toLowerCase().trim();
                const isPaidFull =
                  pType === 'full' || pType === 'full_paid' || pType === 'paid' || pType === 'cash' || pType === 'upi' || pType === 'online';
                const advanceVal = isPaidFull ? totalVal : pType === 'due' ? 0 : Number(order.advance_amount) || 0;
                const remainingVal = isPaidFull ? 0 : pType === 'due' ? totalVal : Math.max(0, totalVal - advanceVal);

                const itemPhoto =
                  order.item_image_url && !order.item_image_url.startsWith('[') ? order.item_image_url : '';

                return (
                  <div
                    key={order.id}
                    className="bg-[#16122c] border border-purple-500/35 hover:border-purple-400/60 rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-xl transition"
                  >
                    {/* Card Row 1: Order # + Status Badge on Left, Overdue / Countdown Pill on Right */}
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span className="px-3 py-1 rounded-lg bg-[#251849] border border-purple-500/40 text-purple-200 text-xs font-black">
                          Order #{order.order_number}
                        </span>
                        <span
                          className={`px-2.5 py-0.5 rounded-md text-[10px] font-black uppercase border ${getStatusBadgeStyle(
                            order.status
                          )}`}
                        >
                          {order.status.replace(/_/g, ' ')}
                        </span>
                      </div>

                      <span
                        className={`px-3 py-1 rounded-lg text-xs font-black inline-flex items-center gap-1.5 ${
                          timeInfo.isOverdue
                            ? 'bg-[#3b1224] text-rose-300 border border-rose-500/50'
                            : countdown.badgeColorClass
                        }`}
                      >
                        {timeInfo.isOverdue && <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />}
                        <span>{countdown.text}</span>
                      </span>
                    </div>

                    {/* Card Row 2: Customer Name + Phone + WhatsApp Button */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-base sm:text-lg font-black text-white">
                          {order.customer_name || `Customer #${order.order_number}`}
                        </h3>
                        {onViewOrder && (
                          <button
                            type="button"
                            onClick={() => onViewOrder(order)}
                            className="px-2.5 py-1 rounded-lg bg-[#211c3d] hover:bg-purple-900/60 text-purple-200 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Eye className="w-3 h-3" />
                            <span>Details</span>
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-2.5 flex-wrap">
                        <a
                          href={`tel:${order.mobile_number}`}
                          className="text-xs sm:text-sm font-bold text-purple-300 hover:text-white inline-flex items-center gap-1.5 font-mono"
                        >
                          <Phone className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                          <span>{order.mobile_number || 'N/A'}</span>
                        </a>

                        <button
                          type="button"
                          onClick={() => handleOpenWhatsAppForRider(order)}
                          className="px-2.5 py-1 rounded-lg bg-emerald-950/90 hover:bg-emerald-900 border border-emerald-500/50 text-emerald-300 text-xs font-extrabold inline-flex items-center gap-1 transition cursor-pointer"
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>WhatsApp</span>
                        </button>

                        <span className="text-[11px] text-slate-400 font-mono">
                          📅 {order.delivery_date || order.order_date} • ⏰{' '}
                          {formatTo12Hour(order.delivery_time_expected || order.order_time) || '06:00 PM'}
                        </span>
                      </div>
                    </div>

                    {/* Card Row 3: Pickup / Delivery Address Bar */}
                    <div className="flex items-center justify-between gap-2 bg-[#1e1938]/90 border border-indigo-950/80 rounded-xl px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <MapPin className="w-4 h-4 text-rose-400 shrink-0" />
                        <span className="text-xs font-semibold text-slate-200 truncate">{addressText}</span>
                      </div>

                      {!isPickup && (
                        <a
                          href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
                            `${addressText}, Chandigarh`
                          )}`}
                          target="_blank"
                          rel="noreferrer"
                          className="px-2.5 py-1 rounded-lg bg-indigo-950 hover:bg-indigo-900 border border-indigo-500/40 text-indigo-200 text-[11px] font-bold inline-flex items-center gap-1 shrink-0"
                        >
                          <Navigation className="w-3 h-3" />
                          <span>Map</span>
                        </a>
                      )}
                    </div>

                    {/* Card Row 4: Dark Item & Price Box matching Screenshot */}
                    <div className="bg-[#0b0918] border border-indigo-950 rounded-xl p-3.5 flex items-center justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="text-sm font-black text-white truncate">
                          {order.item_type || 'Bakery Item'}
                        </div>
                        <div className="text-xs text-slate-400 font-semibold">
                          Qty: {order.quantity || 1} • <span className="text-purple-300 font-bold">{order.outlet || 'Sector 31'}</span>
                        </div>
                        {order.name_on_cake && order.name_on_cake !== '.' && (
                          <div className="text-[11px] text-pink-300 font-bold truncate">
                            🎂 Cake Name: &ldquo;{order.name_on_cake}&rdquo;
                          </div>
                        )}
                      </div>

                      <div className="text-right shrink-0 space-y-1">
                        <div className="text-base sm:text-lg font-black text-emerald-400 font-mono">
                          ₹{totalVal.toLocaleString('en-IN')}
                        </div>
                        {remainingVal > 0 ? (
                          <span className="inline-block px-2 py-0.5 rounded bg-rose-950/90 border border-rose-500/50 text-rose-300 text-[10px] font-black uppercase">
                            COLLECT ₹{remainingVal.toLocaleString('en-IN')}
                          </span>
                        ) : (
                          <span className="inline-block px-2 py-0.5 rounded bg-emerald-950/90 border border-emerald-500/50 text-emerald-300 text-[10px] font-black uppercase">
                            PAID FULL
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Optional Item Reference Photo Preview */}
                    {itemPhoto && (
                      <div
                        onClick={() => setPreviewPhotoOrder(order)}
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#0b0918] border border-indigo-950 hover:border-purple-500/50 cursor-pointer transition"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <img
                            src={itemPhoto}
                            alt={order.item_type}
                            referrerPolicy="no-referrer"
                            className="w-9 h-9 rounded-lg object-cover border border-slate-700 shrink-0"
                          />
                          <span className="text-xs font-bold text-slate-300 truncate">
                            Tap to view cake reference image
                          </span>
                        </div>
                        <Eye className="w-4 h-4 text-purple-400 shrink-0" />
                      </div>
                    )}

                    {/* Quick Dispatch Status Action if order is still Pending/Processing */}
                    {order.status !== 'out_for_delivery' && (
                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="text-[11px] text-slate-400 font-semibold">
                          Assigned Rider:{' '}
                          <strong className="text-purple-200">
                            {order.delivery_partner && order.delivery_partner !== 'Unassigned'
                              ? order.delivery_partner
                              : selectedRider}
                          </strong>
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            const rider =
                              order.delivery_partner && order.delivery_partner !== 'Unassigned'
                                ? order.delivery_partner
                                : selectedRider || 'Gaurav';
                            updateOrderStatus(order.id, 'out_for_delivery', rider);
                          }}
                          className="px-3 py-1 rounded-lg bg-blue-950/90 hover:bg-blue-900 border border-blue-500/50 text-blue-300 text-[11px] font-extrabold inline-flex items-center gap-1 cursor-pointer transition"
                        >
                          <Truck className="w-3 h-3" />
                          <span>Mark Out for Delivery</span>
                        </button>
                      </div>
                    )}

                    {/* Customer Cake Photo Feedback */}
                    <CakeFeedbackBar
                      order={order}
                      actorName={selectedRider || session?.name || 'Rider'}
                      onUpdate={updateOrder}
                      onNotify={showNotification}
                    />

                    {/* Card Row 5: Bottom Action Buttons matching Screenshot */}
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-1">
                      <button
                        type="button"
                        onClick={() => openVerifyModal(order)}
                        className="sm:col-span-8 py-3 px-4 rounded-xl bg-[#00a878] hover:bg-[#00bf88] text-white text-xs sm:text-sm font-black flex items-center justify-center gap-2 shadow-lg shadow-emerald-950/50 transition cursor-pointer"
                      >
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>Verify Delivery &amp; Submit Proof</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleFastDeliver(order)}
                        className="sm:col-span-4 py-3 px-4 rounded-xl bg-[#2a1c19] hover:bg-[#3a2520] border border-amber-500/50 text-amber-400 hover:text-amber-300 text-xs sm:text-sm font-black flex items-center justify-center gap-1.5 transition cursor-pointer"
                      >
                        <Zap className="w-4 h-4 shrink-0 fill-amber-400" />
                        <span>Fast Deliver</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          /* DELIVERED PRODUCTS HISTORY TAB */
          deliveredHistory.length === 0 ? (
            <div className="bg-[#0b0918] border border-indigo-950/80 rounded-2xl p-12 text-center space-y-2">
              <Clock className="w-10 h-10 text-slate-500 mx-auto" />
              <div className="text-sm font-bold text-slate-300">No Delivered Orders Found</div>
              <p className="text-xs text-slate-500">
                Completed deliveries for the selected outlet and date filter will appear here.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {deliveredHistory.map((order) => {
                const timeInfo = getDeliveryTimeInfo(order);
                const deliveredBy = getDeliveredByDisplayName(order);
                const isPendingAdminConfirm = Boolean(order.delivery_confirmation_pending);

                return (
                  <div
                    key={order.id}
                    className={`rounded-2xl p-4 space-y-3 border ${
                      isPendingAdminConfirm
                        ? 'bg-[#132226] border-amber-500/60'
                        : 'bg-[#121629] border-emerald-500/30'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span className="px-2.5 py-1 rounded-lg bg-emerald-950 border border-emerald-500/40 text-emerald-300 text-xs font-black">
                          Order #{order.order_number}
                        </span>
                        <span className="px-2.5 py-0.5 rounded-lg bg-purple-950/80 border border-purple-500/30 text-purple-200 text-[11px] font-bold">
                          📍 {order.outlet || 'Sector 31'}
                        </span>
                      </div>

                      {isPendingAdminConfirm ? (
                        <span className="px-2.5 py-1 rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-300 text-[11px] font-black">
                          ⏳ Waiting Admin/Outlet Confirm (30m Auto-Confirm)
                        </span>
                      ) : (
                        <span className="px-2.5 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 text-[11px] font-black">
                          ✓ Confirmed {String(order.delivery_type || '').toLowerCase().trim() === 'pickup' ? 'Pickup' : 'Delivered'}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-sm font-black text-white">
                          {order.customer_name || `Customer #${order.order_number}`}
                        </div>
                        <div className="text-xs text-slate-400 font-mono">{order.mobile_number}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs font-extrabold text-emerald-300">
                          Delivered By: <span className="text-white">{deliveredBy}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 font-mono">
                          {order.delivery_date} • {timeInfo.actualFormatted}
                        </div>
                      </div>
                    </div>

                    <div className="bg-[#0b0918] border border-indigo-950 rounded-xl p-3 flex items-center justify-between">
                      <div className="text-xs font-bold text-slate-200">
                        {order.item_type} (Qty: {order.quantity || 1})
                      </div>
                      <div className="text-sm font-black text-emerald-400 font-mono">
                        ₹{Number(order.total_amount || 0).toLocaleString('en-IN')}
                      </div>
                    </div>

                    {order.delivery_photo_url && !order.delivery_photo_url.startsWith('[') && (
                      <div
                        onClick={() => setPreviewPhotoOrder(order)}
                        className="flex items-center gap-2.5 p-2 rounded-xl bg-black/30 border border-emerald-500/30 cursor-pointer hover:border-emerald-400"
                      >
                        <img
                          src={order.delivery_photo_url}
                          alt="Delivery Proof"
                          referrerPolicy="no-referrer"
                          className="w-10 h-10 rounded-lg object-cover border border-emerald-500/50"
                        />
                        <span className="text-xs font-bold text-emerald-300">
                          📸 View Uploaded Proof of Delivery Photo
                        </span>
                      </div>
                    )}

                    <CakeFeedbackBar
                      order={order}
                      actorName={selectedRider || session?.name || 'Rider'}
                      onUpdate={updateOrder}
                      onNotify={showNotification}
                    />
                  </div>
                );
              })}
            </div>
          )
        )}
      </div>

      {/* 4. Verify Delivery & Submit Proof Modal (OTP + Live Camera / Photo Upload) */}
      {verifyingOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/85 backdrop-blur-md">
          <div className="bg-[#120f26] border-2 border-emerald-500/60 w-full max-w-lg rounded-3xl overflow-hidden shadow-2xl max-h-[94vh] flex flex-col">
            {/* Modal Header */}
            <div className="px-5 py-4 bg-gradient-to-r from-emerald-950/80 via-[#161233] to-purple-950/60 border-b border-indigo-950 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-400">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black text-white">
                    Verify Delivery &amp; Submit Proof
                  </h3>
                  <p className="text-[11px] text-emerald-300 font-semibold">
                    Order #{verifyingOrder.order_number} • {verifyingOrder.outlet || 'Sector 31'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeVerifyModal}
                className="p-1.5 rounded-xl bg-slate-800/80 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <form onSubmit={handleConfirmProofDelivery} className="p-5 space-y-4 overflow-y-auto">
              {/* Order Summary Strip */}
              <div className="bg-[#090814] border border-indigo-950 rounded-2xl p-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-extrabold text-white truncate">
                    {verifyingOrder.customer_name || `Customer #${verifyingOrder.order_number}`}
                  </div>
                  <div className="text-[11px] text-slate-400 truncate">
                    {verifyingOrder.item_type} (Qty: {verifyingOrder.quantity || 1})
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-sm font-black text-emerald-400 font-mono">
                    ₹{Number(verifyingOrder.total_amount || 0).toLocaleString('en-IN')}
                  </div>
                  <div className="text-[10px] font-mono text-purple-300">
                    Customer OTP: <strong>{verifyingOrder.otp || '1234'}</strong>
                  </div>
                </div>
              </div>

              {/* Delivering Rider Selector */}
              <div>
                <label className="block text-[11px] font-extrabold text-slate-300 uppercase tracking-wider mb-1.5">
                  Delivered By (Rider Name)
                </label>
                <select
                  value={selectedRider}
                  onChange={(e) => {
                    setSelectedRider(e.target.value);
                    updateOrder(verifyingOrder.id, { delivery_partner: e.target.value });
                  }}
                  className="w-full px-3.5 py-2.5 bg-[#090814] border border-indigo-900/80 rounded-xl text-xs font-extrabold text-white focus:outline-none focus:border-purple-500 cursor-pointer"
                >
                  {partners.map((p) => (
                    <option key={p.id} value={p.name} className="bg-slate-900 text-white">
                      🚴 {p.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* OPTION 1: 4-Digit Customer OTP */}
              <div className="bg-[#090814] border border-indigo-950 rounded-2xl p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-black text-amber-300 uppercase tracking-wider flex items-center gap-1.5">
                    <KeyRound className="w-4 h-4 text-amber-400" />
                    <span>Option 1: Enter 4-Digit Customer OTP</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setOtpInput(verifyingOrder.otp || '1234');
                      setProofError(null);
                    }}
                    className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[10px] font-black cursor-pointer"
                  >
                    Auto-Fill OTP ({verifyingOrder.otp || '1234'})
                  </button>
                </div>

                <input
                  type="text"
                  maxLength={6}
                  value={otpInput}
                  onChange={(e) => {
                    setOtpInput(e.target.value.replace(/[^0-9]/g, ''));
                    setProofError(null);
                  }}
                  placeholder="Enter 4-digit OTP (e.g. 1234)"
                  className="w-full px-4 py-2.5 bg-[#120f26] border border-indigo-900 rounded-xl text-center text-lg font-mono font-black tracking-[0.35em] text-amber-300 placeholder:text-xs placeholder:tracking-normal placeholder:font-sans placeholder:text-slate-500 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="flex items-center gap-3">
                <div className="h-px bg-indigo-950 flex-1" />
                <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                  AND / OR SUBMIT CAMERA PHOTO PROOF
                </span>
                <div className="h-px bg-indigo-950 flex-1" />
              </div>

              {/* OPTION 2: Live Camera Capture or Gallery Photo Upload */}
              <div className="bg-[#090814] border border-indigo-950 rounded-2xl p-4 space-y-3">
                <label className="text-xs font-black text-emerald-300 uppercase tracking-wider flex items-center gap-1.5">
                  <Camera className="w-4 h-4 text-emerald-400" />
                  <span>Option 2: Capture Camera Photo / Upload Image Proof</span>
                </label>

                {/* Hidden File Inputs for Mobile Camera & Gallery */}
                <input
                  ref={cameraFileInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={handlePhotoFileSelect}
                  className="hidden"
                />
                <input
                  ref={galleryFileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handlePhotoFileSelect}
                  className="hidden"
                />

                {/* Live WebRTC Video Stream if Camera is Open */}
                {isCameraOpen ? (
                  <div className="space-y-2.5">
                    <div className="relative rounded-2xl overflow-hidden border-2 border-emerald-500 bg-black aspect-video">
                      <video
                        ref={videoRef}
                        autoPlay
                        playsInline
                        muted
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleCaptureFromVideo}
                        className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Camera className="w-4 h-4" />
                        <span>📸 Capture Photo Now</span>
                      </button>
                      <button
                        type="button"
                        onClick={stopCameraStream}
                        className="py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={handleOpenLiveCamera}
                      className="py-3 px-3.5 rounded-xl bg-emerald-950/90 hover:bg-emerald-900 border border-emerald-500/60 text-emerald-300 text-xs font-black flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Camera className="w-4 h-4 shrink-0" />
                      <span>Open Camera &amp; Take Photo</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => galleryFileInputRef.current?.click()}
                      className="py-3 px-3.5 rounded-xl bg-purple-950/90 hover:bg-purple-900 border border-purple-500/60 text-purple-200 text-xs font-black flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Upload className="w-4 h-4 shrink-0" />
                      <span>Upload Image from Gallery</span>
                    </button>
                  </div>
                )}

                {/* Captured / Uploaded Photo Preview */}
                {proofPhotoDataUrl && (
                  <div className="relative rounded-xl overflow-hidden border border-emerald-500/60 bg-black/50 p-2 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={proofPhotoDataUrl}
                        alt="Delivery Proof Preview"
                        className="w-16 h-16 rounded-lg object-cover border border-emerald-400 shrink-0"
                      />
                      <div className="min-w-0">
                        <span className="text-xs font-black text-emerald-400 flex items-center gap-1">
                          <Check className="w-3.5 h-3.5" /> Photo Attached Ready!
                        </span>
                        <span className="text-[11px] text-slate-400 block">
                          Will be visible on Admin &amp; Outlet Dashboard card
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setProofPhotoDataUrl('')}
                      className="p-1.5 rounded-lg bg-rose-950/80 text-rose-300 hover:bg-rose-900 cursor-pointer shrink-0"
                      title="Remove Photo"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {proofError && (
                <div className="p-3 bg-rose-950/70 border border-rose-500/60 rounded-xl text-xs text-rose-200 font-bold">
                  ⚠️ {proofError}
                </div>
              )}

              {/* Submit Button */}
              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-indigo-950">
                <button
                  type="button"
                  onClick={closeVerifyModal}
                  className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingProof}
                  className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 text-xs sm:text-sm font-black shadow-lg shadow-emerald-950/60 flex items-center gap-1.5 cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4 stroke-[2.5]" />
                  <span>{isSubmittingProof ? 'Submitting...' : 'Complete Delivery (Start 30m Confirm Timer)'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Lightbox Modal for Viewing Item / Proof Photos */}
      {previewPhotoOrder && (
        <div
          onClick={() => setPreviewPhotoOrder(null)}
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-[#110e24] border border-purple-500/40 rounded-2xl p-3 max-w-lg w-full space-y-2"
          >
            <div className="flex items-center justify-between pb-2 border-b border-indigo-950">
              <span className="text-xs font-black text-white">
                Order #{previewPhotoOrder.order_number} — {previewPhotoOrder.item_type}
              </span>
              <button
                type="button"
                onClick={() => setPreviewPhotoOrder(null)}
                className="p-1 rounded-lg bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <img
              src={
                (previewPhotoOrder.delivery_photo_url && !previewPhotoOrder.delivery_photo_url.startsWith('[')
                  ? previewPhotoOrder.delivery_photo_url
                  : previewPhotoOrder.item_image_url) || ''
              }
              alt="Order Preview"
              referrerPolicy="no-referrer"
              className="w-full max-h-[75vh] object-contain rounded-xl bg-black"
            />
          </div>
        </div>
      )}
    </div>
  );
};

export default DeliveryDashboard;
