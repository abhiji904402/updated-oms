import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Check,
  CheckCheck,
  Clock,
  AlertTriangle,
  XCircle,
  Send,
  RefreshCw,
  Trash2,
  ExternalLink,
  Copy,
  Webhook,
  Search,
  MessageSquare,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  ShieldCheck,
  Inbox,
  ArrowLeft,
  Activity,
  Info,
  CheckCircle2
} from 'lucide-react';

export interface WhatsAppStatusStep {
  status: string;
  timestamp: string;
  note?: string;
  error_code?: string;
}

export interface WhatsAppLogEntry {
  id: string;
  timestamp: string;
  direction?: 'outbound' | 'inbound';
  recipient_phone?: string;
  phone?: string;
  customer_name?: string;
  order_number?: number | string;
  order_id?: string;
  type?: string;
  status?: string;
  meta_status?: string;
  webhook_confirmed?: boolean;
  webhook_updated_at?: string;
  meta_message_id?: string;
  template_name?: string;
  template_language?: string;
  template_params?: string[];
  delivery_mode?: 'template' | 'template_fallback' | 'text_fallback' | 'gateway' | 'socket';
  rendered_template_body?: string;
  template_error?: string;
  error?: string;
  error_code?: string;
  error_title?: string;
  error_details?: string;
  error_hint?: string;
  message?: string;
  sent_via?: string;
  device_number?: string;
  direct_url?: string;
  sent_at?: string;
  delivered_at?: string;
  read_at?: string;
  failed_at?: string;
  pricing_category?: string;
  order_data?: Record<string, any>;
  auto_retry_scheduled?: boolean;
  status_history?: WhatsAppStatusStep[];
}

interface WebhookInfoResponse {
  success: boolean;
  callbackPath: string;
  callbackUrl: string;
  verifyToken: string;
  verifyTokenLockedByEnv: boolean;
  signatureCheckEnabled: boolean;
  signatureStrict?: boolean;
  appSecretDiagnostic?: {
    configured?: boolean;
    length?: number;
    isHex32?: boolean;
    startsWithEAA?: boolean;
  };
  stats: {
    lastVerifiedAt: string | null;
    lastEventAt: string | null;
    totalEvents: number;
    statusUpdates: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    inboundMessages: number;
  };
  events: any[];
}

interface Props {
  logs: WhatsAppLogEntry[];
  onRefresh: () => Promise<void> | void;
  onClearLogs: () => Promise<void> | void;
  showNotification: (msg: string) => void;
}

type StatusFilter = 'all' | 'delivered' | 'read' | 'sent' | 'failed' | 'queued' | 'inbound';

function normalizePhoneKey(raw?: string): string {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return 'unknown';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function formatDisplayPhone(raw?: string): string {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return raw || 'Unknown';
  if (digits.length === 10) return `+91 ${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+91 ${digits.slice(2)}`;
  }
  return `+${digits}`;
}

function formatShortTime(ts?: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateTime(ts?: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString([], {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function getEffectiveStatus(log: WhatsAppLogEntry): string {
  if (log.direction === 'inbound' || log.status === 'received') return 'received';
  const s = String(log.status || log.meta_status || 'sent').toLowerCase();
  if (s === 'accepted') return 'sent';
  return s;
}

function StatusTicks({ log, size = 'sm' }: { log: WhatsAppLogEntry; size?: 'sm' | 'md' }) {
  const st = getEffectiveStatus(log);
  const iconCls = size === 'md' ? 'w-4 h-4' : 'w-3.5 h-3.5';

  if (st === 'received') {
    return <span className="text-[10px] font-bold text-indigo-300">Inbound</span>;
  }
  if (st === 'read') {
    return (
      <span className="inline-flex items-center gap-0.5 text-sky-400" title="Read by customer (Meta Webhook verified)">
        <CheckCheck className={iconCls} />
      </span>
    );
  }
  if (st === 'delivered') {
    return (
      <span className="inline-flex items-center gap-0.5 text-emerald-400" title="Delivered to customer phone">
        <CheckCheck className={iconCls} />
      </span>
    );
  }
  if (st === 'sent') {
    return (
      <span className="inline-flex items-center gap-0.5 text-slate-300" title="Sent / Accepted by Meta API (awaiting webhook delivery confirmation)">
        <Check className={iconCls} />
      </span>
    );
  }
  if (st === 'failed') {
    return (
      <span className="inline-flex items-center gap-0.5 text-rose-400" title={log.error || 'Delivery failed'}>
        <XCircle className={iconCls} />
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-0.5 text-amber-400" title="Queued in Outbox">
      <Clock className={iconCls} />
    </span>
  );
}

function StatusBadge({ log }: { log: WhatsAppLogEntry }) {
  const st = getEffectiveStatus(log);
  if (st === 'read') {
    return (
      <span className="px-2 py-0.5 rounded-lg text-[10px] font-black uppercase bg-sky-950/90 text-sky-300 border border-sky-500/40 inline-flex items-center gap-1">
        <CheckCheck className="w-3 h-3" />
        <span>Read</span>
      </span>
    );
  }
  if (st === 'delivered') {
    return (
      <span className="px-2 py-0.5 rounded-lg text-[10px] font-black uppercase bg-emerald-950/90 text-emerald-300 border border-emerald-500/40 inline-flex items-center gap-1">
        <CheckCheck className="w-3 h-3" />
        <span>{log.webhook_confirmed ? 'Delivered ✓' : 'Delivered'}</span>
      </span>
    );
  }
  if (st === 'sent') {
    return (
      <span className="px-2 py-0.5 rounded-lg text-[10px] font-black uppercase bg-slate-800/90 text-sky-200 border border-sky-500/30 inline-flex items-center gap-1">
        <Check className="w-3 h-3" />
        <span>Sent (API OK)</span>
      </span>
    );
  }
  if (st === 'failed') {
    return (
      <span className="px-2 py-0.5 rounded-lg text-[10px] font-black uppercase bg-rose-950/90 text-rose-300 border border-rose-500/50 inline-flex items-center gap-1">
        <XCircle className="w-3 h-3" />
        <span>Failed{log.error_code ? ` #${log.error_code}` : ''}</span>
      </span>
    );
  }
  if (st === 'received') {
    return (
      <span className="px-2 py-0.5 rounded-lg text-[10px] font-black uppercase bg-indigo-950/90 text-indigo-300 border border-indigo-500/40 inline-flex items-center gap-1">
        <Inbox className="w-3 h-3" />
        <span>Customer Reply</span>
      </span>
    );
  }
  return (
    <span className="px-2 py-0.5 rounded-lg text-[10px] font-black uppercase bg-amber-950/90 text-amber-300 border border-amber-500/40 inline-flex items-center gap-1">
      <Clock className="w-3 h-3" />
      <span>Queued</span>
    </span>
  );
}

export const WhatsAppDispatchDiagnostics: React.FC<Props> = ({
  logs,
  onRefresh,
  onClearLogs,
  showNotification
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [listMode, setListMode] = useState<'chats' | 'timeline'>('chats');
  const [selectedPhoneKey, setSelectedPhoneKey] = useState<string | null>(null);
  const [highlightedLogId, setHighlightedLogId] = useState<string | null>(null);
  const [expandedDiagnosticIds, setExpandedDiagnosticIds] = useState<Record<string, boolean>>({});
  const [retryingLogId, setRetryingLogId] = useState<string | null>(null);
  const [quickReplyText, setQuickReplyText] = useState('');
  const [isSendingReply, setIsSendingReply] = useState(false);

  // Meta Webhook Setup & Live Event Monitor State
  const [webhookInfo, setWebhookInfo] = useState<WebhookInfoResponse | null>(null);
  const [showWebhookPanel, setShowWebhookPanel] = useState<boolean>(true);
  const [showWebhookEvents, setShowWebhookEvents] = useState<boolean>(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [isTestingWebhook, setIsTestingWebhook] = useState<boolean>(false);
  const [customVerifyToken, setCustomVerifyToken] = useState<string>('');
  const [isSavingToken, setIsSavingToken] = useState<boolean>(false);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  const fetchWebhookInfo = useCallback(async () => {
    try {
      const res = await fetch('/api/whatsapp/webhook-info');
      if (res.ok) {
        const data: WebhookInfoResponse = await res.json();
        setWebhookInfo(data);
        setCustomVerifyToken((prev) => prev || data.verifyToken || '');
      }
    } catch {}
  }, []);

  useEffect(() => {
    fetchWebhookInfo();
    const t = setInterval(fetchWebhookInfo, 8000);
    return () => clearInterval(t);
  }, [fetchWebhookInfo]);

  const effectiveCallbackUrl = useMemo(() => {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return `${window.location.origin}/api/whatsapp/webhook`;
    }
    return webhookInfo?.callbackUrl || '/api/whatsapp/webhook';
  }, [webhookInfo]);

  const handleCopy = (label: string, val: string) => {
    if (!val) return;
    navigator.clipboard?.writeText(val).catch(() => {});
    setCopiedField(label);
    showNotification(`Copied ${label} to clipboard!`);
    setTimeout(() => setCopiedField(null), 1600);
  };

  const handleTestWebhook = async () => {
    setIsTestingWebhook(true);
    try {
      const res = await fetch('/api/whatsapp/webhook-test', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        showNotification(data.message || 'Webhook pipeline verified!');
        await fetchWebhookInfo();
        setShowWebhookEvents(true);
      } else {
        showNotification(data.error || 'Webhook self-test failed');
      }
    } catch {
      showNotification('Network error testing webhook');
    } finally {
      setIsTestingWebhook(false);
    }
  };

  const handleSaveVerifyToken = async () => {
    if (!customVerifyToken.trim()) return;
    setIsSavingToken(true);
    try {
      const res = await fetch('/api/whatsapp/webhook-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verifyToken: customVerifyToken.trim() })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showNotification('Webhook Verify Token updated! Paste the same token into Meta Dashboard.');
        await fetchWebhookInfo();
      } else {
        showNotification(data.error || 'Could not update verify token');
      }
    } catch {
      showNotification('Network error updating verify token');
    } finally {
      setIsSavingToken(false);
    }
  };

  // Compute summary metrics
  const stats = useMemo(() => {
    let delivered = 0;
    let read = 0;
    let sent = 0;
    let failed = 0;
    let queued = 0;
    let inbound = 0;
    for (const l of logs) {
      const st = getEffectiveStatus(l);
      if (st === 'delivered') delivered++;
      else if (st === 'read') read++;
      else if (st === 'sent') sent++;
      else if (st === 'failed') failed++;
      else if (st === 'queued') queued++;
      else if (st === 'received') inbound++;
    }
    return { total: logs.length, delivered, read, sent, failed, queued, inbound };
  }, [logs]);

  // Filter logs
  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return logs.filter((l) => {
      const st = getEffectiveStatus(l);
      if (statusFilter === 'delivered' && st !== 'delivered') return false;
      if (statusFilter === 'read' && st !== 'read') return false;
      if (statusFilter === 'sent' && st !== 'sent') return false;
      if (statusFilter === 'failed' && st !== 'failed') return false;
      if (statusFilter === 'queued' && st !== 'queued') return false;
      if (statusFilter === 'inbound' && st !== 'received') return false;

      if (!q) return true;
      return (
        String(l.order_number || '').toLowerCase().includes(q) ||
        String(l.recipient_phone || l.phone || '').toLowerCase().includes(q) ||
        String(l.customer_name || '').toLowerCase().includes(q) ||
        String(l.message || '').toLowerCase().includes(q) ||
        String(l.rendered_template_body || '').toLowerCase().includes(q) ||
        String(l.error || '').toLowerCase().includes(q) ||
        String(l.error_code || '').toLowerCase().includes(q) ||
        String(l.template_name || '').toLowerCase().includes(q)
      );
    });
  }, [logs, searchQuery, statusFilter]);

  // Group into customer chat threads for "Message Sent List" -> click to open Chat Screen
  const chatThreads = useMemo(() => {
    const map = new Map<
      string,
      {
        phoneKey: string;
        displayPhone: string;
        rawPhone: string;
        customerName: string;
        latestLog: WhatsAppLogEntry;
        orderNumbers: string[];
        totalCount: number;
        failedCount: number;
        deliveredCount: number;
        readCount: number;
        inboundCount: number;
      }
    >();

    for (const l of filteredLogs) {
      const rawPhone = l.recipient_phone || l.phone || 'Unknown';
      const key = normalizePhoneKey(rawPhone);
      const st = getEffectiveStatus(l);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          phoneKey: key,
          displayPhone: formatDisplayPhone(rawPhone),
          rawPhone,
          customerName: l.customer_name || formatDisplayPhone(rawPhone),
          latestLog: l,
          orderNumbers: l.order_number ? [String(l.order_number)] : [],
          totalCount: 1,
          failedCount: st === 'failed' ? 1 : 0,
          deliveredCount: st === 'delivered' || st === 'read' ? 1 : 0,
          readCount: st === 'read' ? 1 : 0,
          inboundCount: st === 'received' ? 1 : 0
        });
      } else {
        existing.totalCount += 1;
        if (st === 'failed') existing.failedCount += 1;
        if (st === 'delivered' || st === 'read') existing.deliveredCount += 1;
        if (st === 'read') existing.readCount += 1;
        if (st === 'received') existing.inboundCount += 1;
        if (l.order_number && !existing.orderNumbers.includes(String(l.order_number))) {
          existing.orderNumbers.push(String(l.order_number));
        }
        if (
          existing.customerName.startsWith('+') ||
          existing.customerName === 'Customer' ||
          existing.customerName.startsWith('WhatsApp ')
        ) {
          if (l.customer_name && !l.customer_name.startsWith('WhatsApp ')) {
            existing.customerName = l.customer_name;
          }
        }
        if (new Date(l.timestamp).getTime() > new Date(existing.latestLog.timestamp).getTime()) {
          existing.latestLog = l;
        }
      }
    }

    return Array.from(map.values()).sort(
      (a, b) => new Date(b.latestLog.timestamp).getTime() - new Date(a.latestLog.timestamp).getTime()
    );
  }, [filteredLogs]);

  // Auto-select first chat on desktop when logs load
  useEffect(() => {
    if (!selectedPhoneKey && chatThreads.length > 0 && typeof window !== 'undefined' && window.innerWidth >= 1024) {
      setSelectedPhoneKey(chatThreads[0].phoneKey);
    }
  }, [chatThreads, selectedPhoneKey]);

  // Messages for currently selected customer chat screen (ALL messages for this phone, oldest -> newest like WhatsApp!)
  const selectedThreadMessages = useMemo(() => {
    if (!selectedPhoneKey) return [];
    return logs
      .filter((l) => normalizePhoneKey(l.recipient_phone || l.phone) === selectedPhoneKey)
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  }, [logs, selectedPhoneKey]);

  const selectedThreadMeta = useMemo(() => {
    if (!selectedPhoneKey) return null;
    const fromThreads = chatThreads.find((t) => t.phoneKey === selectedPhoneKey);
    if (fromThreads) return fromThreads;
    if (selectedThreadMessages.length === 0) return null;
    const latest = selectedThreadMessages[selectedThreadMessages.length - 1];
    const rawPhone = latest.recipient_phone || latest.phone || 'Unknown';
    return {
      phoneKey: selectedPhoneKey,
      displayPhone: formatDisplayPhone(rawPhone),
      rawPhone,
      customerName: latest.customer_name || formatDisplayPhone(rawPhone),
      latestLog: latest,
      orderNumbers: Array.from(
        new Set(selectedThreadMessages.filter((m) => m.order_number).map((m) => String(m.order_number)))
      ),
      totalCount: selectedThreadMessages.length,
      failedCount: selectedThreadMessages.filter((m) => getEffectiveStatus(m) === 'failed').length,
      deliveredCount: selectedThreadMessages.filter((m) => ['delivered', 'read'].includes(getEffectiveStatus(m))).length,
      readCount: selectedThreadMessages.filter((m) => getEffectiveStatus(m) === 'read').length,
      inboundCount: selectedThreadMessages.filter((m) => getEffectiveStatus(m) === 'received').length
    };
  }, [selectedPhoneKey, chatThreads, selectedThreadMessages]);

  useEffect(() => {
    if (chatScrollRef.current && selectedThreadMessages.length > 0) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [selectedPhoneKey, selectedThreadMessages.length]);

  const handleOpenChatForLog = (log: WhatsAppLogEntry) => {
    const key = normalizePhoneKey(log.recipient_phone || log.phone);
    setSelectedPhoneKey(key);
    setHighlightedLogId(log.id);
    if (getEffectiveStatus(log) === 'failed' || log.template_error) {
      setExpandedDiagnosticIds((prev) => ({ ...prev, [log.id]: true }));
    }
  };

  const handleRetrySend = async (log: WhatsAppLogEntry) => {
    const phone = log.recipient_phone || log.phone;
    if (!phone) return;
    setRetryingLogId(log.id);
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone,
          message: log.message || 'Order update from Broomies Bakery.',
          orderNumber: log.order_number,
          orderId: log.order_id,
          customerName: log.customer_name,
          type: log.type && log.type !== 'webhook_sync' && log.type !== 'inbound_reply' ? log.type : 'confirm',
          orderData: log.order_data,
          strictAuto: true,
          forceResend: true
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showNotification(`Resent via ${data.sentVia || 'WhatsApp API'}! Watch status ticks update live.`);
      } else {
        showNotification(`Retry failed: ${data.error || 'Check diagnostics in log'}`);
      }
      await onRefresh();
    } catch {
      showNotification('Network error retrying message');
    } finally {
      setRetryingLogId(null);
    }
  };

  const handleSendQuickReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedThreadMeta || !quickReplyText.trim()) return;
    setIsSendingReply(true);
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: selectedThreadMeta.rawPhone,
          message: quickReplyText.trim(),
          orderNumber: selectedThreadMeta.orderNumbers[0] || undefined,
          customerName: selectedThreadMeta.customerName,
          type: 'custom',
          strictAuto: true
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setQuickReplyText('');
        showNotification(`Sent to ${selectedThreadMeta.displayPhone} via ${data.sentVia || 'WhatsApp API'}`);
        await onRefresh();
      } else {
        showNotification(`Send failed: ${data.error || 'See error details in chat'}`);
        await onRefresh();
      }
    } catch {
      showNotification('Network error sending message');
    } finally {
      setIsSendingReply(false);
    }
  };

  const isWebhookLive = Boolean(webhookInfo?.stats?.lastVerifiedAt || (webhookInfo?.stats?.statusUpdates || 0) > 0 || (webhookInfo?.stats?.inboundMessages || 0) > 0);

  const metaBillingBlockedLogs = useMemo(
    () => logs.filter((l) => getEffectiveStatus(l) === 'failed' && String(l.error_code || '') === '131042'),
    [logs]
  );

  const metaRateLimitLogs = useMemo(
    () => logs.filter((l) => getEffectiveStatus(l) === 'failed' && ['130429', '131056'].includes(String(l.error_code || ''))),
    [logs]
  );

  return (
    <div className="space-y-4">
      {metaBillingBlockedLogs.length > 0 && (
        <div className="bg-rose-950/85 border-2 border-rose-500/60 rounded-3xl p-4 sm:p-5 shadow-2xl space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-rose-500/20 border border-rose-400/50 text-rose-300 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm sm:text-base font-black text-rose-100">
                  Meta WhatsApp Billing Hold Detected (Error #131042 — {metaBillingBlockedLogs.length} message{metaBillingBlockedLogs.length > 1 ? 's' : ''} blocked)
                </h3>
                <p className="text-xs text-rose-200/90 mt-1 leading-relaxed">
                  Meta has paused outbound WhatsApp templates on your WABA account due to a payment method or unpaid balance issue (e.g. declined card, missing card, or pending RBI e-mandate). Fix your payment card in <strong>Meta Business Suite → Billing &amp; Payments → WhatsApp Accounts</strong> so customer messages &amp; QR payment links resume immediately.
                </p>
              </div>
            </div>
            <a
              href="https://business.facebook.com/billing_hub/accounts"
              target="_blank"
              rel="noopener noreferrer"
              className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold inline-flex items-center gap-1.5 shrink-0 self-start sm:self-center"
            >
              <span>Open Meta Billing</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </div>
          {metaRateLimitLogs.length > 0 && (
            <p className="text-[11px] text-amber-200/90 pt-2 border-t border-rose-500/30">
              Note: {metaRateLimitLogs.length} message{metaRateLimitLogs.length > 1 ? 's' : ''} also hit Meta Rate Limit (#130429). Server-side deduplication, 1.5s send pacing, and automatic 20s backoff retries are active.
            </p>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* 1. META WEBHOOK SETUP & LIVE DIAGNOSTIC RECEIVER PANEL            */}
      {/* ================================================================= */}
      <div className="bg-[#0b131e] border border-indigo-500/35 rounded-3xl p-4 sm:p-5 space-y-4 shadow-2xl">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3">
            <div className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 border ${
              isWebhookLive
                ? 'bg-emerald-950/80 border-emerald-500/40 text-emerald-400'
                : 'bg-indigo-950/80 border-indigo-500/40 text-indigo-300'
            }`}>
              <Webhook className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm sm:text-base font-black text-white">
                  Meta WhatsApp Webhook (Live Delivery Ticks &amp; Error Tracker)
                </h3>
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase border ${
                  isWebhookLive
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-500/40'
                    : 'bg-amber-950 text-amber-300 border-amber-500/40'
                }`}>
                  {isWebhookLive ? '● LIVE RECEIVING' : '● READY — CONNECT IN META'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Meta Cloud API confirms real delivery (<span className="text-emerald-300">✓✓ Delivered</span> / <span className="text-sky-300">✓✓ Read</span>) and real failure reasons (<span className="text-rose-300">131047 / 131026 / 132001</span>) only via this Webhook.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <button
              type="button"
              onClick={handleTestWebhook}
              disabled={isTestingWebhook}
              className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Activity className={`w-3.5 h-3.5 ${isTestingWebhook ? 'animate-spin' : ''}`} />
              <span>{isTestingWebhook ? 'Testing...' : 'Test Webhook'}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowWebhookPanel((v) => !v)}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              {showWebhookPanel ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              <span>{showWebhookPanel ? 'Hide Setup' : 'Webhook Setup'}</span>
            </button>
          </div>
        </div>

        {showWebhookPanel && (
          <div className="space-y-3 pt-2 border-t border-slate-800/80">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {/* Callback URL */}
              <div className="bg-[#070b12] border border-slate-800 rounded-2xl p-3.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-indigo-300">
                    1. CALLBACK URL (Paste in Meta Dashboard)
                  </span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleCopy('Production URL', 'https://br-oms.ai.studio/api/whatsapp/webhook')}
                      className="px-2 py-0.5 rounded-lg bg-emerald-950 hover:bg-emerald-900 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                      title="Use this for live production deployment"
                    >
                      {copiedField === 'Production URL' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>Copy br-oms.ai.studio URL</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopy('Current URL', effectiveCallbackUrl)}
                      className="px-2 py-0.5 rounded-lg bg-indigo-950 hover:bg-indigo-900 border border-indigo-500/40 text-indigo-200 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                    >
                      {copiedField === 'Current URL' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>Copy Current</span>
                    </button>
                  </div>
                </div>
                <div className="font-mono text-xs text-emerald-300 break-all bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-sans text-slate-400 font-bold">Production URL:</span>
                    <span className="text-emerald-300 font-bold select-all">https://br-oms.ai.studio/api/whatsapp/webhook</span>
                  </div>
                  {effectiveCallbackUrl !== 'https://br-oms.ai.studio/api/whatsapp/webhook' && (
                    <div className="flex items-center justify-between gap-2 border-t border-slate-900 pt-1 text-[11px] text-slate-400">
                      <span className="text-[10px] font-sans text-slate-500 font-bold">Current Tab:</span>
                      <span className="text-slate-300 select-all truncate">{effectiveCallbackUrl}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Verify Token */}
              <div className="bg-[#070b12] border border-slate-800 rounded-2xl p-3.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-indigo-300">
                    2. VERIFY TOKEN {webhookInfo?.verifyTokenLockedByEnv ? '(Env Secret Locked)' : '(Editable)'}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy('Verify Token', webhookInfo?.verifyToken || customVerifyToken)}
                    className="px-2 py-0.5 rounded-lg bg-indigo-950 hover:bg-indigo-900 border border-indigo-500/40 text-indigo-200 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                  >
                    {copiedField === 'Verify Token' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedField === 'Verify Token' ? 'Copied' : 'Copy Token'}</span>
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={webhookInfo?.verifyTokenLockedByEnv ? (webhookInfo.verifyToken || '') : customVerifyToken}
                    disabled={Boolean(webhookInfo?.verifyTokenLockedByEnv)}
                    onChange={(e) => setCustomVerifyToken(e.target.value)}
                    className="flex-1 bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2 text-xs font-mono text-amber-300 focus:outline-none focus:border-indigo-500 disabled:opacity-80"
                  />
                  {!webhookInfo?.verifyTokenLockedByEnv && (
                    <button
                      type="button"
                      onClick={handleSaveVerifyToken}
                      disabled={isSavingToken}
                      className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-extrabold cursor-pointer disabled:opacity-50"
                    >
                      {isSavingToken ? '...' : 'Save'}
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Setup instructions + live stats bar */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-[#070b12] border border-slate-800/80 rounded-2xl px-4 py-3 text-[11px]">
              <div className="text-slate-300 space-y-0.5">
                <div className="font-bold text-white flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Meta Setup Steps:</span>
                </div>
                <p className="text-slate-400">
                  Meta Developers &rarr; Your App &rarr; <strong className="text-slate-200">WhatsApp &rarr; Configuration &rarr; Webhook &rarr; Edit</strong> &rarr; Paste URL &amp; Verify Token &rarr; Click <strong className="text-emerald-300">Verify and Save</strong> &rarr; Subscribe to <code className="text-amber-300">messages</code> field.
                </p>
              </div>

              <div className="flex items-center gap-3 shrink-0 flex-wrap">
                <div className="text-right">
                  <div className="text-[10px] uppercase font-bold text-slate-500">Webhook Events</div>
                  <div className="text-xs font-mono font-black text-emerald-400">
                    {webhookInfo?.stats?.totalEvents || 0} total • {webhookInfo?.stats?.statusUpdates || 0} statuses • {webhookInfo?.stats?.inboundMessages || 0} replies
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowWebhookEvents((v) => !v)}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 text-[11px] font-bold cursor-pointer"
                >
                  {showWebhookEvents ? 'Hide Raw Events' : `Webhook Log (${webhookInfo?.events?.length || 0})`}
                </button>
              </div>
            </div>

            {showWebhookEvents && (
              <div className="bg-[#06090f] border border-slate-800 rounded-2xl p-3 space-y-2 max-h-52 overflow-y-auto">
                <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  Recent Incoming Meta Webhook Events
                </div>
                {!webhookInfo?.events?.length ? (
                  <p className="text-xs text-slate-500 py-2">
                    No webhook callbacks received yet. Click &quot;Test Webhook&quot; or connect the Callback URL in Meta Developers Dashboard.
                  </p>
                ) : (
                  webhookInfo.events.map((ev: any) => (
                    <div
                      key={ev.id}
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 bg-[#0d1220] border border-slate-800/80 rounded-xl px-3 py-2 text-[11px]"
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-black uppercase ${
                          ev.status === 'failed'
                            ? 'bg-rose-950 text-rose-300'
                            : ev.status === 'delivered' || ev.status === 'read' || ev.status === 'verified' || ev.status === 'ok'
                              ? 'bg-emerald-950 text-emerald-300'
                              : 'bg-indigo-950 text-indigo-300'
                        }`}>
                          {ev.kind}: {ev.status || 'received'}
                        </span>
                        {ev.recipient_phone && (
                          <span className="font-mono text-white font-bold">{ev.recipient_phone}</span>
                        )}
                        {ev.error_code && (
                          <span className="text-rose-300 font-bold">
                            Error #{ev.error_code}: {ev.error_title || ev.error_details}
                          </span>
                        )}
                        {ev.note && <span className="text-slate-300">{ev.note}</span>}
                        {ev.preview && <span className="text-indigo-200 font-mono">&quot;{ev.preview}&quot;</span>}
                      </div>
                      <span className="text-[10px] font-mono text-slate-500 shrink-0">
                        {formatDateTime(ev.received_at)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ================================================================= */}
      {/* 2. DISPATCH LOGS & INTERACTIVE CHAT SCREEN CONTAINER              */}
      {/* ================================================================= */}
      <div className="bg-[#0d111d] border border-slate-800/90 rounded-3xl p-4 sm:p-5 space-y-4 shadow-2xl">
        {/* Header + Actions */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-base sm:text-lg font-black text-white flex items-center gap-2">
              <MessageSquare className="w-5 h-5 text-emerald-400" />
              <span>Dispatch Logs, Error Diagnostics &amp; Live Chat Screen</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Click any customer or sent message below to open the full WhatsApp Chat Screen with live delivery ticks, Meta error reasons, and 1-click retry.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="bg-[#090d16] border border-slate-800 rounded-xl p-1 flex items-center gap-1">
              <button
                type="button"
                onClick={() => setListMode('chats')}
                className={`px-3 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer transition ${
                  listMode === 'chats' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                Sent List ({chatThreads.length})
              </button>
              <button
                type="button"
                onClick={() => setListMode('timeline')}
                className={`px-3 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer transition ${
                  listMode === 'timeline' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                All Logs ({filteredLogs.length})
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                onRefresh();
                fetchWebhookInfo();
              }}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Sync</span>
            </button>

            <button
              type="button"
              onClick={onClearLogs}
              disabled={logs.length === 0}
              className="px-3 py-1.5 rounded-xl bg-rose-950/70 hover:bg-rose-900 border border-rose-500/40 text-rose-300 text-xs font-bold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Clear</span>
            </button>
          </div>
        </div>

        {/* Summary Filter Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2">
          {[
            { id: 'all' as StatusFilter, label: 'All Total', count: stats.total, color: 'text-white border-slate-700 bg-[#111726]' },
            { id: 'delivered' as StatusFilter, label: 'Delivered ✓✓', count: stats.delivered, color: 'text-emerald-300 border-emerald-500/40 bg-emerald-950/30' },
            { id: 'read' as StatusFilter, label: 'Read ✓✓', count: stats.read, color: 'text-sky-300 border-sky-500/40 bg-sky-950/30' },
            { id: 'sent' as StatusFilter, label: 'Sent (API ✓)', count: stats.sent, color: 'text-slate-200 border-sky-500/25 bg-slate-900/80' },
            { id: 'failed' as StatusFilter, label: 'Failed / Error', count: stats.failed, color: 'text-rose-300 border-rose-500/50 bg-rose-950/40' },
            { id: 'queued' as StatusFilter, label: 'Queued', count: stats.queued, color: 'text-amber-300 border-amber-500/40 bg-amber-950/30' },
            { id: 'inbound' as StatusFilter, label: 'Replies', count: stats.inbound, color: 'text-indigo-300 border-indigo-500/40 bg-indigo-950/30' }
          ].map((pill) => {
            const active = statusFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setStatusFilter(pill.id)}
                className={`rounded-2xl px-3 py-2.5 border text-left transition cursor-pointer ${pill.color} ${
                  active ? 'ring-2 ring-emerald-400 scale-[1.01]' : 'opacity-80 hover:opacity-100'
                }`}
              >
                <div className="text-[10px] font-extrabold uppercase tracking-wider opacity-80">{pill.label}</div>
                <div className="text-lg font-black font-mono mt-0.5">{pill.count}</div>
              </button>
            );
          })}
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by order #, phone number, customer name, template, or error code (e.g. 131047, 5045)..."
            className="w-full bg-[#111827] border border-slate-800 rounded-xl pl-10 pr-4 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
        </div>

        {/* ================================================================= */}
        {/* 3. MASTER-DETAIL SPLIT: LEFT MESSAGE SENT LIST / RIGHT CHAT SCREEN */}
        {/* ================================================================= */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-h-[540px]">
          {/* LEFT PANEL: MESSAGE SENT LIST / CHRONOLOGICAL DISPATCH LOGS */}
          <div className={`lg:col-span-5 flex flex-col bg-[#090d16] border border-slate-800 rounded-2xl overflow-hidden ${
            selectedPhoneKey ? 'hidden lg:flex' : 'flex'
          }`}>
            <div className="px-4 py-3 bg-[#111726] border-b border-slate-800 flex items-center justify-between">
              <span className="text-xs font-black text-white uppercase tracking-wider">
                {listMode === 'chats' ? `Message Sent List (${chatThreads.length})` : `Dispatch Logs (${filteredLogs.length})`}
              </span>
              <span className="text-[10px] text-slate-400">Click row to open Chat Screen &rarr;</span>
            </div>

            <div className="flex-1 overflow-y-auto max-h-[600px] divide-y divide-slate-800/70">
              {listMode === 'chats' ? (
                chatThreads.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-400">
                    No messages match your current filter.
                  </div>
                ) : (
                  chatThreads.map((thread) => {
                    const isSelected = selectedPhoneKey === thread.phoneKey;
                    const latest = thread.latestLog;
                    const hasWarning = Boolean(latest.template_error) || thread.failedCount > 0;
                    const initials = (thread.customerName || 'C').slice(0, 2).toUpperCase();
                    return (
                      <button
                        key={thread.phoneKey}
                        type="button"
                        onClick={() => {
                          setSelectedPhoneKey(thread.phoneKey);
                          setHighlightedLogId(latest.id);
                        }}
                        className={`w-full text-left p-3.5 transition cursor-pointer flex items-start gap-3 ${
                          isSelected
                            ? 'bg-emerald-950/45 border-l-4 border-l-emerald-400'
                            : 'hover:bg-[#111827]/80 border-l-4 border-l-transparent'
                        }`}
                      >
                        <div className={`w-10 h-10 rounded-full flex items-center justify-center text-xs font-black shrink-0 border ${
                          thread.failedCount > 0
                            ? 'bg-rose-950 border-rose-500/50 text-rose-300'
                            : 'bg-[#08291e] border-emerald-500/40 text-emerald-300'
                        }`}>
                          {initials}
                        </div>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-black text-white truncate">
                              {thread.customerName}
                            </span>
                            <span className="text-[10px] font-mono text-slate-500 shrink-0">
                              {formatShortTime(latest.timestamp)}
                            </span>
                          </div>

                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[11px] font-mono text-emerald-400 font-bold">
                              {thread.displayPhone}
                            </span>
                            {thread.orderNumbers.slice(0, 2).map((num) => (
                              <span
                                key={num}
                                className="px-1.5 py-0.5 rounded bg-purple-950 text-purple-300 border border-purple-500/30 text-[10px] font-bold font-mono"
                              >
                                #{num}
                              </span>
                            ))}
                            {thread.failedCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-rose-950 text-rose-300 border border-rose-500/40 text-[10px] font-black">
                                {thread.failedCount} Failed
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                            <StatusTicks log={latest} />
                            <span className="truncate">
                              {latest.rendered_template_body || latest.message}
                            </span>
                          </div>

                          {hasWarning && (latest.error || latest.template_error) && (
                            <div className="text-[10px] text-rose-300 bg-rose-950/60 border border-rose-500/30 rounded-lg px-2 py-1 truncate">
                              ⚠ {latest.error || latest.template_error}
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })
                )
              ) : filteredLogs.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">
                  No dispatch logs found.
                </div>
              ) : (
                filteredLogs.map((log) => {
                  const isSelected = highlightedLogId === log.id;
                  const st = getEffectiveStatus(log);
                  return (
                    <div
                      key={log.id}
                      onClick={() => handleOpenChatForLog(log)}
                      className={`p-3.5 transition cursor-pointer space-y-2 ${
                        isSelected
                          ? 'bg-emerald-950/40 border-l-4 border-l-emerald-400'
                          : 'hover:bg-[#111827]/80 border-l-4 border-l-transparent'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono text-xs font-black text-white">
                              {formatDisplayPhone(log.recipient_phone || log.phone)}
                            </span>
                            {log.order_number && (
                              <span className="px-1.5 py-0.5 rounded bg-purple-950 text-purple-300 text-[10px] font-bold font-mono">
                                #{log.order_number}
                              </span>
                            )}
                            {log.type && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] font-bold uppercase">
                                {log.type}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {log.customer_name || 'Customer'} • {formatDateTime(log.timestamp)}
                          </div>
                        </div>
                        <StatusBadge log={log} />
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                        {log.template_name && (
                          <span className="px-2 py-0.5 rounded bg-[#0c1d18] text-emerald-300 border border-emerald-500/30 font-mono">
                            Template: {log.template_name}
                          </span>
                        )}
                        {log.delivery_mode === 'text_fallback' && (
                          <span className="px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-500/40 font-bold">
                            ⚠ Text Fallback (24h window only)
                          </span>
                        )}
                        {log.sent_via && (
                          <span className="text-slate-500 truncate">{log.sent_via}</span>
                        )}
                      </div>

                      <p className="text-[11px] text-slate-300 line-clamp-2 font-mono">
                        {log.rendered_template_body || log.message}
                      </p>

                      {(st === 'failed' || log.error || log.template_error) && (
                        <div className="bg-rose-950/60 border border-rose-500/40 rounded-xl p-2.5 space-y-1 text-[11px]">
                          <div className="font-black text-rose-300 flex items-center gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>
                              {log.error_code ? `Error #${log.error_code}: ` : ''}
                              {log.error || log.template_error}
                            </span>
                          </div>
                          {log.error_hint && (
                            <div className="text-rose-200/90 text-[10px] leading-relaxed">
                              Cause / Fix: {log.error_hint}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* RIGHT PANEL: LIVE WHATSAPP CHAT SCREEN & DELIVERY DIAGNOSTICS */}
          <div className={`lg:col-span-7 flex flex-col bg-[#070c12] border border-slate-800 rounded-2xl overflow-hidden ${
            selectedPhoneKey ? 'flex' : 'hidden lg:flex'
          }`}>
            {selectedThreadMeta ? (
              <>
                {/* Chat Screen Header */}
                <div className="px-4 py-3 bg-[#111926] border-b border-slate-800 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <button
                      type="button"
                      onClick={() => setSelectedPhoneKey(null)}
                      className="lg:hidden p-1.5 rounded-lg bg-slate-800 text-slate-200 cursor-pointer"
                      aria-label="Back to sent list"
                    >
                      <ArrowLeft className="w-4 h-4" />
                    </button>
                    <div className="w-10 h-10 rounded-full bg-emerald-950 border border-emerald-500/40 flex items-center justify-center text-emerald-300 font-black text-xs shrink-0">
                      {(selectedThreadMeta.customerName || 'C').slice(0, 2).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-black text-white truncate">
                          {selectedThreadMeta.customerName}
                        </span>
                        <span className="text-xs font-mono text-emerald-400 font-bold">
                          {selectedThreadMeta.displayPhone}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-slate-400 flex-wrap mt-0.5">
                        <span>{selectedThreadMeta.totalCount} messages</span>
                        {selectedThreadMeta.deliveredCount > 0 && (
                          <span className="text-emerald-400 font-bold">
                            • {selectedThreadMeta.deliveredCount} delivered
                          </span>
                        )}
                        {selectedThreadMeta.failedCount > 0 && (
                          <span className="text-rose-400 font-bold">
                            • {selectedThreadMeta.failedCount} failed
                          </span>
                        )}
                        {selectedThreadMeta.orderNumbers.map((num) => (
                          <span key={num} className="px-1.5 py-0.2 rounded bg-purple-950/90 text-purple-300 font-mono">
                            Order #{num}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>

                  <a
                    href={`https://wa.me/${selectedThreadMeta.rawPhone.replace(/[^0-9]/g, '')}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1.5 rounded-xl bg-emerald-950 hover:bg-emerald-900 border border-emerald-500/40 text-emerald-300 text-[11px] font-extrabold flex items-center gap-1.5 shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open WA</span>
                  </a>
                </div>

                {/* Chat Thread Messages Canvas */}
                <div
                  ref={chatScrollRef}
                  className="flex-1 overflow-y-auto p-4 space-y-3.5 max-h-[480px] bg-[#060b10]"
                >
                  {selectedThreadMessages.map((msg) => {
                    const isInbound = msg.direction === 'inbound' || msg.status === 'received';
                    const st = getEffectiveStatus(msg);
                    const isFailed = st === 'failed';
                    const hasDiagIssue = isFailed || Boolean(msg.template_error) || msg.delivery_mode === 'text_fallback';
                    const isDiagOpen = Boolean(expandedDiagnosticIds[msg.id]) || isFailed;
                    const isHighlighted = highlightedLogId === msg.id;

                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${isInbound ? 'items-start' : 'items-end'}`}
                      >
                        <div
                          className={`max-w-[92%] sm:max-w-[82%] rounded-2xl px-4 py-3 space-y-2 border shadow-lg transition ${
                            isInbound
                              ? 'bg-[#131b2b] border-indigo-500/35 text-slate-100 rounded-tl-sm'
                              : isFailed
                                ? 'bg-[#251018] border-rose-500/55 text-rose-50 rounded-tr-sm'
                                : 'bg-[#08241c] border-emerald-500/35 text-emerald-50 rounded-tr-sm'
                          } ${isHighlighted ? 'ring-2 ring-amber-400/70' : ''}`}
                        >
                          {/* Bubble Top Meta Row */}
                          <div className="flex items-center justify-between gap-2 flex-wrap border-b border-white/10 pb-1.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {isInbound ? (
                                <span className="text-[10px] font-black uppercase text-indigo-300">
                                  Customer Reply
                                </span>
                              ) : (
                                <>
                                  {msg.order_number && (
                                    <span className="px-1.5 py-0.5 rounded bg-purple-950/90 text-purple-200 text-[10px] font-black font-mono">
                                      Order #{msg.order_number}
                                    </span>
                                  )}
                                  <span className="text-[10px] font-black uppercase text-emerald-300">
                                    {msg.type || 'message'}
                                  </span>
                                  {msg.template_name && (
                                    <span className="px-1.5 py-0.5 rounded bg-black/30 text-emerald-200/90 text-[10px] font-mono">
                                      {msg.template_name}
                                    </span>
                                  )}
                                </>
                              )}
                            </div>
                            <StatusBadge log={msg} />
                          </div>

                          {/* Actual Message Text */}
                          <pre className="text-xs font-sans whitespace-pre-wrap leading-relaxed break-words">
                            {msg.rendered_template_body || msg.message}
                          </pre>

                          {/* Delivery Status Footer + WhatsApp Ticks */}
                          <div className="flex items-center justify-between gap-3 pt-1 text-[10px] text-slate-400 flex-wrap">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedDiagnosticIds((prev) => ({
                                    ...prev,
                                    [msg.id]: !prev[msg.id]
                                  }))
                                }
                                className="text-sky-300 hover:text-sky-200 font-bold flex items-center gap-1 cursor-pointer"
                              >
                                <Info className="w-3 h-3" />
                                <span>{isDiagOpen ? 'Hide Delivery Details' : 'Inspect Delivery Status'}</span>
                              </button>
                              {!isInbound && (isFailed || st === 'sent' || st === 'queued') && (
                                <button
                                  type="button"
                                  onClick={() => handleRetrySend(msg)}
                                  disabled={retryingLogId === msg.id}
                                  className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                >
                                  <RotateCcw className={`w-3 h-3 ${retryingLogId === msg.id ? 'animate-spin' : ''}`} />
                                  <span>{retryingLogId === msg.id ? 'Retrying...' : 'Resend'}</span>
                                </button>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5 font-mono">
                              <span>{formatDateTime(msg.timestamp)}</span>
                              <StatusTicks log={msg} size="md" />
                            </div>
                          </div>

                          {/* Detailed Error & Delivery Timeline Diagnostics */}
                          {isDiagOpen && (
                            <div className="mt-2 pt-2.5 border-t border-white/10 space-y-2 text-[11px]">
                              {hasDiagIssue && (
                                <div className="bg-rose-950/80 border border-rose-500/50 rounded-xl p-2.5 space-y-1">
                                  <div className="font-black text-rose-200 flex items-center gap-1.5">
                                    <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                                    <span>
                                      {msg.error_code ? `Meta Error #${msg.error_code}: ` : ''}
                                      {msg.error_title || (isFailed ? 'Delivery Failed' : 'Template Warning')}
                                    </span>
                                  </div>
                                  {(msg.error || msg.template_error) && (
                                    <p className="text-rose-100/90 font-mono text-[10px] break-words">
                                      {msg.error || msg.template_error}
                                    </p>
                                  )}
                                  {msg.error_hint && (
                                    <p className="text-amber-200 text-[10px] font-semibold">
                                      Solution: {msg.error_hint}
                                    </p>
                                  )}
                                </div>
                              )}

                              {/* Delivery Info Grid */}
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 bg-black/35 rounded-xl p-2.5 text-[10px] font-mono">
                                <div>
                                  <span className="text-slate-500">Sent Via: </span>
                                  <span className="text-slate-200">{msg.sent_via || 'WhatsApp API'}</span>
                                </div>
                                <div>
                                  <span className="text-slate-500">Mode: </span>
                                  <span className="text-emerald-300">{msg.delivery_mode || 'standard'}</span>
                                </div>
                                {msg.meta_message_id && (
                                  <div className="sm:col-span-2 truncate">
                                    <span className="text-slate-500">Meta WAMID: </span>
                                    <span className="text-slate-300">{msg.meta_message_id}</span>
                                  </div>
                                )}
                                <div>
                                  <span className="text-slate-500">Webhook Confirmed: </span>
                                  <span className={msg.webhook_confirmed ? 'text-emerald-400 font-bold' : 'text-amber-300'}>
                                    {msg.webhook_confirmed ? 'YES (Live Meta Receipt)' : 'Waiting for Meta Webhook'}
                                  </span>
                                </div>
                                {msg.delivered_at && (
                                  <div>
                                    <span className="text-slate-500">Delivered At: </span>
                                    <span className="text-emerald-300">{formatDateTime(msg.delivered_at)}</span>
                                  </div>
                                )}
                                {msg.read_at && (
                                  <div>
                                    <span className="text-slate-500">Read At: </span>
                                    <span className="text-sky-300">{formatDateTime(msg.read_at)}</span>
                                  </div>
                                )}
                              </div>

                              {/* Status Timeline Steps */}
                              {Array.isArray(msg.status_history) && msg.status_history.length > 0 && (
                                <div className="space-y-1 bg-black/25 rounded-xl p-2.5">
                                  <div className="text-[10px] font-black uppercase text-slate-400">
                                    Delivery Timeline
                                  </div>
                                  {msg.status_history.map((step, i) => (
                                    <div key={i} className="flex items-start gap-2 text-[10px]">
                                      <CheckCircle2 className={`w-3 h-3 mt-0.5 shrink-0 ${
                                        step.status === 'failed'
                                          ? 'text-rose-400'
                                          : step.status === 'read'
                                            ? 'text-sky-400'
                                            : step.status === 'delivered'
                                              ? 'text-emerald-400'
                                              : 'text-slate-400'
                                      }`} />
                                      <div className="min-w-0">
                                        <span className="font-bold uppercase text-white">{step.status}</span>
                                        <span className="text-slate-500 font-mono ml-1.5">
                                          {formatDateTime(step.timestamp)}
                                        </span>
                                        {step.note && (
                                          <div className="text-slate-300 break-words">{step.note}</div>
                                        )}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Quick Direct Message Input inside Chat Screen */}
                <form
                  onSubmit={handleSendQuickReply}
                  className="p-3 bg-[#111926] border-t border-slate-800 flex items-center gap-2"
                >
                  <input
                    type="text"
                    value={quickReplyText}
                    onChange={(e) => setQuickReplyText(e.target.value)}
                    placeholder={`Send WhatsApp update to ${selectedThreadMeta.displayPhone} (uses approved template)...`}
                    className="flex-1 bg-[#070b12] border border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                  <button
                    type="submit"
                    disabled={isSendingReply || !quickReplyText.trim()}
                    className="px-4 py-2.5 rounded-xl bg-[#0ea568] hover:bg-emerald-500 text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{isSendingReply ? 'Sending...' : 'Send'}</span>
                  </button>
                </form>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-10 text-center space-y-3">
                <div className="w-14 h-14 rounded-2xl bg-emerald-950/60 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
                  <MessageSquare className="w-7 h-7" />
                </div>
                <div className="text-sm font-black text-white">Select a Customer from Message Sent List</div>
                <p className="text-xs text-slate-400 max-w-sm">
                  Click any phone number or order log on the left to inspect its live WhatsApp Chat Screen, real delivery ticks, webhook timeline, and exact error diagnostics.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default WhatsAppDispatchDiagnostics;
