import React, { useEffect, useState, useRef } from 'react';
import { useOMS } from '../lib/store';
import { Order } from '../types';
import { isOrderForToday } from '../lib/orderLogic';
import { matchesOutlet } from '../lib/outletUtils';
import { getTodayDateStr, getCountdownInfo, formatTo12Hour, playGentleReminderChime } from '../lib/timeUtils';
import { BellRing, Check, Volume2, VolumeX } from 'lucide-react';

export const ManagerAlarmSystem: React.FC = () => {
  const { session, orders } = useOMS();
  const [ackedAlarms, setAckedAlarms] = useState<Set<string>>(new Set());
  const [activeAlarmOrder, setActiveAlarmOrder] = useState<Order | null>(null);

  const ordersRef = useRef(orders);
  useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  useEffect(() => {
    if (session.role !== 'manager' && session.role !== 'admin' && session.role !== 'outlet') {
      setActiveAlarmOrder(null);
      return;
    }

    const checkAlarms = () => {
      // Don't trigger a new one if one is currently ringing
      if (activeAlarmOrder) return;

      const todayStr = getTodayDateStr();
      const currentOrders = ordersRef.current || [];
      
      const upcomingOrder = currentOrders.find(o => {
        if (o.status === 'delivered' || o.status === 'cancelled' || o.status === 'missed') return false;
        
        // Outlet specific filter
        if (session.role === 'outlet' && session.outlet && !matchesOutlet(o.outlet, session.outlet)) {
          return false;
        }

        const timeStr = o.delivery_time_expected || o.order_time;
        if (!timeStr) return false;
            
        // Ensure it's for today
        if (!isOrderForToday(o, todayStr)) return false;

        // Has it already been acked?
        if (ackedAlarms.has(o.id)) return false;

        const cInfo = getCountdownInfo(o.delivery_date || todayStr, timeStr);

        // If it's 30 mins or less away, and not super old (e.g., past 2 hours)
        if (cInfo.minutesRemaining <= 30 && cInfo.minutesRemaining >= -120) {
          return true;
        }
        return false;
      });

      if (upcomingOrder) {
        setActiveAlarmOrder(upcomingOrder);
      }
    };

    const interval = setInterval(checkAlarms, 15000); // check every 15 secs
    const initialTimer = setTimeout(checkAlarms, 1500);

    return () => {
      clearInterval(interval);
      clearTimeout(initialTimer);
    };
  }, [session.role, session.outlet, activeAlarmOrder, ackedAlarms]);

  return (
    <>
      {activeAlarmOrder && (
        <AlarmModal 
          order={activeAlarmOrder} 
          onAcknowledge={() => {
            setAckedAlarms(prev => {
              const next = new Set(prev);
              next.add(activeAlarmOrder.id);
              return next;
            });
            setActiveAlarmOrder(null);
          }} 
        />
      )}
    </>
  );
};

const AlarmModal: React.FC<{ order: Order, onAcknowledge: () => void }> = ({ order, onAcknowledge }) => {
  const [isMuted, setIsMuted] = useState(false);

  // Gentle, pleasant marimba chime every 4 seconds (max 6 chimes) until muted or acknowledged
  useEffect(() => {
    if (isMuted) return;

    let chimeCount = 0;
    const triggerChime = () => {
      if (chimeCount >= 6) return;
      chimeCount += 1;
      playGentleReminderChime();
    };

    triggerChime();
    const intervalId = setInterval(triggerChime, 4000);

    return () => {
      clearInterval(intervalId);
    };
  }, [isMuted, order.id]);

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-sm animate-in fade-in duration-200" onClick={(e) => e.stopPropagation()}>
      <div className="relative bg-rose-950 border-2 border-rose-500 rounded-2xl w-full max-w-sm shadow-2xl shadow-rose-900/50 overflow-hidden text-center p-6 space-y-6">
        <button
          type="button"
          onClick={() => setIsMuted((prev) => !prev)}
          className="absolute top-3 right-3 p-2 rounded-xl bg-rose-900/60 hover:bg-rose-800/80 text-rose-200 transition"
          title={isMuted ? 'Unmute chime' : 'Mute chime'}
        >
          {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
        </button>

        <div className="flex justify-center">
          <div className="w-20 h-20 bg-rose-500/20 rounded-full flex items-center justify-center animate-pulse">
            <BellRing className="w-10 h-10 text-rose-400 animate-bounce" />
          </div>
        </div>
        
        <div>
          <h2 className="text-2xl font-black text-white mb-2 uppercase tracking-wide">
            Delivery Reminder
          </h2>
          <p className="text-rose-200 font-medium">
            Order <strong className="text-white">#{order.order_number}</strong> is scheduled for <strong className="text-white">{formatTo12Hour(order.delivery_time_expected || order.order_time || '')}</strong>.
          </p>
          <p className="text-xs text-rose-300/80 mt-2">
            Please assign a rider or confirm status.
          </p>
        </div>

        <button
          onClick={onAcknowledge}
          className="w-full py-3.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-black uppercase tracking-wider shadow-lg shadow-rose-900/50 flex items-center justify-center gap-2 transition active:scale-95"
        >
          <Check className="w-5 h-5" />
          OK, UNDERSTOOD
        </button>
      </div>
    </div>
  );
};
