export interface OverviewMetrics {
  orders: {
    total: number;
    placed: number;
    accepted: number;
    ready: number;
    assigned: number;
    picked_up: number;
    delivered: number;
    cancelled: number;
  };
  riders: {
    total: number;
    online: number;
    total_capacity: number;
    active_load: number;
    utilization_percent: number;
  };
  dispatch_queue: {
    pending: number;
    processing: number;
    dispatched: number;
  };
  features: {
    eval_actors: boolean;
    route_batching: boolean;
    surge_aware_dispatch: boolean;
    rate_limiting: boolean;
  };
  timestamp: string;
}

export interface DemoActors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export interface OrderItem {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: string;
  payment_status: string;
  total: number;
  delivery_address: string;
  delivery_lat: number;
  delivery_lng: number;
  created_at: string;
  updated_at: string;
}

export interface TrackingEvent {
  event_type: string;
  order_id: string;
  status: string;
  rider_id: string | null;
  rider_location: { lat: number; lng: number } | null;
  eta_seconds: number | null;
  eta_minutes: number | null;
  distance_remaining_km: number | null;
  rider_online: boolean | null;
  timestamp: string;
}

export interface RiderOffer {
  offer_id: string;
  order_id: string;
  expires_at: string;
  status: string;
  dispatch_attempt: number;
}

export interface SupportAnswer {
  order_id: string;
  answer: string;
  order_status: string;
  delay_reason: string;
  eta_seconds: number | null;
  evidence: string[];
  data_timestamp: string;
  mode: 'llm_tool_calling' | 'deterministic_fallback';
  tools_used: string[];
  fallback_reason?: string;
}

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');

export async function apiRequest<T>(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };

  const res = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (data as { error?: { message?: string } })?.error?.message ?? `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

/**
 * Authenticated fetch-based SSE reader so JWT tokens are sent strictly in the
 * Authorization Bearer header (never exposed in URL query parameters).
 */
export async function streamOrderTracking(
  orderId: string,
  token: string,
  signal: AbortSignal,
  onEvent: (event: TrackingEvent) => void,
  onStatusChange: (status: 'connecting' | 'connected' | 'disconnected') => void,
): Promise<void> {
  onStatusChange('connecting');
  const res = await fetch(`${API_BASE}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });

  if (!res.ok || !res.body) {
    onStatusChange('disconnected');
    throw new Error(`SSE stream failed (HTTP ${res.status})`);
  }

  onStatusChange('connected');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const chunk = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        sep = buffer.indexOf('\n\n');

        let dataLine = '';
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data:')) {
            dataLine = line.slice(5).trim();
          }
        }
        if (dataLine) {
          onEvent(JSON.parse(dataLine) as TrackingEvent);
        }
      }
    }
  } finally {
    onStatusChange('disconnected');
  }
}
