import { onMounted, onUnmounted } from 'vue';
import { api } from '../api';

const POLL_INTERVAL_MS = 60_000;
const INITIAL_DELAY_MS = 4_000;

function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

/**
 * Server-side notification feed for autonomous-agent results. Distinct from
 * useDueNotifications (which is purely client-side, polling the todos store
 * for overdue dates). This composable polls /api/notifications, fires a
 * browser Notification per unread row, and marks each row read so the next
 * tick doesn't re-fire.
 *
 * Permission is NOT requested automatically — same rationale as
 * useDueNotifications: browsers block non-user-initiated prompts. The
 * existing requestNotificationPermission() from useDueNotifications is the
 * shared user-gesture entry point.
 */
export function useAgentNotifications() {
  let intervalId: number | null = null;
  let initialId: number | null = null;
  let running = false;

  async function scan() {
    if (running) return;
    if (!notificationsSupported()) return;
    if (Notification.permission !== 'granted') return;
    running = true;
    try {
      const { notifications } = await api.notifications.list(true);
      for (const n of notifications) {
        try {
          const opts: NotificationOptions = {
            body: n.body || '',
            tag:  `werkbank-agent-${n.id}`,
          };
          const notif = new Notification(n.title || 'Agent', opts);
          if (n.link) {
            notif.onclick = () => {
              window.focus();
              window.location.assign(n.link!);
              notif.close();
            };
          }
        } catch {
          // ignore — some browsers throw in insecure contexts
        }
        try { await api.notifications.markRead(n.id); } catch { /* ignore */ }
      }
    } catch {
      // Network errors are transient; just try again next tick.
    } finally {
      running = false;
    }
  }

  onMounted(() => {
    initialId  = window.setTimeout(scan, INITIAL_DELAY_MS);
    intervalId = window.setInterval(scan, POLL_INTERVAL_MS);
  });

  onUnmounted(() => {
    if (initialId  !== null) { window.clearTimeout(initialId);  initialId  = null; }
    if (intervalId !== null) { window.clearInterval(intervalId); intervalId = null; }
  });
}
