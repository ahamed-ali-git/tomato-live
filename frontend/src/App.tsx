import { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiRequest,
  streamOrderTracking,
  type DemoActors,
  type OrderItem,
  type OverviewMetrics,
  type RiderOffer,
  type SupportAnswer,
  type TrackingEvent,
} from './api';

type Tab = 'overview' | 'customer' | 'restaurant' | 'rider';

export function App() {
  const [tab, setTab] = useState<Tab>('overview');
  const [overview, setOverview] = useState<OverviewMetrics | null>(null);
  const [actors, setActors] = useState<DemoActors | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Customer state
  const [activeOrder, setActiveOrder] = useState<OrderItem | null>(null);
  const [orderTotal, setOrderTotal] = useState('299.50');
  const [orderAddress, setOrderAddress] = useState('100 Feet Road, Indiranagar, Bengaluru');
  const [sseStatus, setSseStatus] = useState<'connecting' | 'connected' | 'disconnected'>('disconnected');
  const [events, setEvents] = useState<TrackingEvent[]>([]);
  const [question, setQuestion] = useState('Where is my order and why is it delayed?');
  const [supportAnswer, setSupportAnswer] = useState<SupportAnswer | null>(null);
  const sseAbortRef = useRef<AbortController | null>(null);

  // Restaurant & Rider state
  const [restaurantOrders, setRestaurantOrders] = useState<OrderItem[]>([]);
  const [riderOrders, setRiderOrders] = useState<OrderItem[]>([]);
  const [riderOffers, setRiderOffers] = useState<RiderOffer[]>([]);
  const [riderCoords, setRiderCoords] = useState({ lat: 12.972, lng: 77.595 });
  const [nowMs, setNowMs] = useState(Date.now());

  const loadOverview = useCallback(async () => {
    try {
      const data = await apiRequest<OverviewMetrics>('/api/ops/overview');
      setOverview(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load overview');
    }
  }, []);

  const loadRoleOrders = useCallback(async (demoActors: DemoActors | null) => {
    if (!demoActors) return;
    try {
      const [restRes, riderRes, offersRes] = await Promise.all([
        apiRequest<{ orders: OrderItem[] }>('/api/orders', { token: demoActors.restaurants[0].token }),
        apiRequest<{ orders: OrderItem[] }>('/api/orders', { token: demoActors.riders[0].token }),
        apiRequest<{ offers: RiderOffer[] }>(
          `/api/riders/${demoActors.riders[0].id}/offers`,
          { token: demoActors.riders[0].token },
        ),
      ]);
      setRestaurantOrders(restRes.orders);
      setRiderOrders(riderRes.orders);
      setRiderOffers(offersRes.offers);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh role views');
    }
  }, []);

  useEffect(() => {
    void loadOverview();
    const timer = setInterval(() => {
      void loadOverview();
      if (actors) void loadRoleOrders(actors);
    }, 4000);
    return () => clearInterval(timer);
  }, [actors, loadOverview, loadRoleOrders]);

  useEffect(() => {
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  const connectSse = useCallback(
    (orderId: string, token: string) => {
      sseAbortRef.current?.abort();
      const controller = new AbortController();
      sseAbortRef.current = controller;
      setEvents([]);

      let attempt = 0;
      const runStream = async () => {
        while (!controller.signal.aborted) {
          try {
            await streamOrderTracking(
              orderId,
              token,
              controller.signal,
              (ev) => {
                attempt = 0;
                setEvents((prev) => [ev, ...prev].slice(0, 30));
                setActiveOrder((curr) =>
                  curr && curr.id === ev.order_id
                    ? { ...curr, status: ev.status, assigned_rider_id: ev.rider_id }
                    : curr,
                );
              },
              setSseStatus,
            );
          } catch (err) {
            if (controller.signal.aborted) return;
            setError(err instanceof Error ? err.message : 'SSE connection error; retrying...');
          }
          if (controller.signal.aborted) return;
          attempt += 1;
          const backoffMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt, 4)));
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
      };

      void runStream();
    },
    [],
  );

  useEffect(() => () => sseAbortRef.current?.abort(), []);

  async function provisionDemoActors() {
    setError(null);
    setBusy(true);
    try {
      const created = await apiRequest<DemoActors>('/api/eval/actors', {
        method: 'POST',
        body: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        },
      });
      setActors(created);
      // Push initial rider location so rider is online in Redis GEO
      await apiRequest(`/api/riders/${created.riders[0].id}/location`, {
        method: 'POST',
        token: created.riders[0].token,
        body: riderCoords,
      });
      await loadRoleOrders(created);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to provision demo actors');
    } finally {
      setBusy(false);
    }
  }

  async function createDemoOrder() {
    if (!actors) return;
    setError(null);
    setBusy(true);
    try {
      const amount = Number(orderTotal);
      const order = await apiRequest<OrderItem>('/api/orders', {
        method: 'POST',
        token: actors.customers[0].token,
        headers: { 'Idempotency-Key': `ui-${crypto.randomUUID()}` },
        body: {
          restaurant_id: actors.restaurants[0].id,
          items: [{ name: 'Demo Biryani Combo', quantity: 1, unit_price: amount }],
          total: amount,
          delivery_address: orderAddress,
          delivery_lat: 12.975,
          delivery_lng: 77.61,
        },
      });
      setActiveOrder(order);
      setSupportAnswer(null);
      connectSse(order.id, actors.customers[0].token);
      await loadRoleOrders(actors);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Order creation failed');
    } finally {
      setBusy(false);
    }
  }

  async function payDemoOrder() {
    if (!activeOrder || !actors) return;
    setError(null);
    setBusy(true);
    try {
      await apiRequest('/api/ops/demo/pay', {
        method: 'POST',
        token: actors.customers[0].token,
        body: { order_id: activeOrder.id, amount: activeOrder.total },
      });
      const updated = await apiRequest<OrderItem>(`/api/orders/${activeOrder.id}`, {
        token: actors.customers[0].token,
      });
      setActiveOrder(updated);
      await loadRoleOrders(actors);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Demo payment failed');
    } finally {
      setBusy(false);
    }
  }

  async function askAiSupport() {
    if (!actors || !activeOrder) return;
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest<SupportAnswer>('/api/support/ask', {
        method: 'POST',
        token: actors.customers[0].token,
        body: { order_id: activeOrder.id, question },
      });
      setSupportAnswer(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Support request failed');
    } finally {
      setBusy(false);
    }
  }

  async function transitionOrder(orderId: string, status: string, token: string) {
    setError(null);
    setBusy(true);
    try {
      await apiRequest(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token,
        body: { status },
      });
      await loadRoleOrders(actors);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to transition to ${status}`);
    } finally {
      setBusy(false);
    }
  }

  async function acceptOffer(offerId: string) {
    if (!actors) return;
    setError(null);
    setBusy(true);
    try {
      await apiRequest(`/api/riders/${actors.riders[0].id}/offers/${offerId}/accept`, {
        method: 'POST',
        token: actors.riders[0].token,
      });
      await loadRoleOrders(actors);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Offer acceptance failed');
    } finally {
      setBusy(false);
    }
  }

  async function sendLocationPing() {
    if (!actors) return;
    setError(null);
    const next = {
      lat: Number((riderCoords.lat + 0.001).toFixed(6)),
      lng: Number((riderCoords.lng + 0.001).toFixed(6)),
    };
    setRiderCoords(next);
    try {
      await apiRequest(`/api/riders/${actors.riders[0].id}/location`, {
        method: 'POST',
        token: actors.riders[0].token,
        body: next,
      });
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Location ping failed');
    }
  }

  const latestEvent = events[0] ?? null;

  return (
    <div>
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span>Tomato Live Operations</span>
          <span className="badge badge-demo">Synthetic Demo Session</span>
        </div>
        <div className="btn-row">
          <a href="/docs" target="_blank" rel="noreferrer" className="btn btn-outline" style={{ color: '#fff', borderColor: '#475569', textDecoration: 'none' }}>
            OpenAPI Docs
          </a>
          <button className="btn" onClick={provisionDemoActors} disabled={busy}>
            {actors ? 'Reset Demo Actors' : 'Start Demo Session'}
          </button>
        </div>
      </header>

      <main className="container">
        {error && <div className="error-box">{error}</div>}
        {!actors && (
          <div className="info-box">
            Click <strong>Start Demo Session</strong> to provision isolated synthetic Customer, Restaurant, and Rider actors via <code>POST /api/eval/actors</code>. No secrets are exposed in the browser.
          </div>
        )}

        <div className="tabs">
          {(['overview', 'customer', 'restaurant', 'rider'] as Tab[]).map((t) => (
            <button
              key={t}
              className={`tab ${tab === t ? 'active' : ''}`}
              onClick={() => setTab(t)}
            >
              {t === 'overview' && 'Operations Overview'}
              {t === 'customer' && 'Customer View'}
              {t === 'restaurant' && 'Restaurant View'}
              {t === 'rider' && 'Rider View'}
            </button>
          ))}
        </div>

        {tab === 'overview' && (
          <>
            <div className="grid-kpis">
              <div className="kpi">
                <div className="kpi-label">Total Orders</div>
                <div className="kpi-value">{overview?.orders.total ?? '—'}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">READY Orders</div>
                <div className="kpi-value">{overview?.orders.ready ?? '—'}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Assigned</div>
                <div className="kpi-value">{overview?.orders.assigned ?? '—'}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Delivered</div>
                <div className="kpi-value">{overview?.orders.delivered ?? '—'}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Online Riders</div>
                <div className="kpi-value">{overview?.riders.online ?? '—'}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Capacity Utilization</div>
                <div className="kpi-value">
                  {overview ? `${overview.riders.utilization_percent}%` : '—'}
                </div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Outbox Pending</div>
                <div className="kpi-value">{overview?.dispatch_queue.pending ?? '—'}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Outbox Dispatched</div>
                <div className="kpi-value">{overview?.dispatch_queue.dispatched ?? '—'}</div>
              </div>
            </div>

            <div className="card">
              <h3>Active Feature Flags (Live from Backend)</h3>
              <div className="btn-row">
                <span className={`badge ${overview?.features.eval_actors ? 'badge-ok' : 'badge-navy'}`}>
                  EVAL_ACTORS: {String(overview?.features.eval_actors ?? false)}
                </span>
                <span className={`badge ${overview?.features.route_batching ? 'badge-ok' : 'badge-navy'}`}>
                  ROUTE_BATCHING: {String(overview?.features.route_batching ?? false)}
                </span>
                <span className={`badge ${overview?.features.surge_aware_dispatch ? 'badge-ok' : 'badge-navy'}`}>
                  SURGE_DISPATCH: {String(overview?.features.surge_aware_dispatch ?? false)}
                </span>
                <span className={`badge ${overview?.features.rate_limiting ? 'badge-ok' : 'badge-navy'}`}>
                  RATE_LIMITING: {String(overview?.features.rate_limiting ?? false)}
                </span>
                <button className="btn btn-outline" onClick={() => void loadOverview()}>
                  Refresh Now
                </button>
              </div>
              <p className="muted" style={{ marginTop: 10 }}>
                Last updated: {overview?.timestamp ?? 'Loading...'}
              </p>
            </div>
          </>
        )}

        {tab === 'customer' && (
          <div className="grid-2">
            <div>
              <div className="card">
                <h2>Create Demonstration Order</h2>
                <div className="field">
                  <label>Order Total (INR)</label>
                  <input value={orderTotal} onChange={(e) => setOrderTotal(e.target.value)} />
                </div>
                <div className="field">
                  <label>Delivery Address</label>
                  <input value={orderAddress} onChange={(e) => setOrderAddress(e.target.value)} />
                </div>
                <div className="btn-row">
                  <button className="btn" onClick={createDemoOrder} disabled={!actors || busy}>
                    Place Order
                  </button>
                  <button
                    className="btn btn-navy"
                    onClick={payDemoOrder}
                    disabled={!activeOrder || activeOrder.payment_status === 'captured' || busy}
                  >
                    Simulate Server-Signed Payment
                  </button>
                  {activeOrder && actors && (
                    <button
                      className="btn btn-outline"
                      onClick={() => connectSse(activeOrder.id, actors.customers[0].token)}
                    >
                      Reconnect SSE
                    </button>
                  )}
                </div>
                {activeOrder && (
                  <div style={{ marginTop: 14, fontSize: 13 }}>
                    <div>
                      <strong>Order ID:</strong> <span className="mono">{activeOrder.id}</span>
                    </div>
                    <div>
                      <strong>Status:</strong>{' '}
                      <span className="badge badge-warn">{activeOrder.status}</span>{' '}
                      <strong>Payment:</strong>{' '}
                      <span className="badge badge-navy">{activeOrder.payment_status}</span>
                    </div>
                    <div style={{ marginTop: 6 }}>
                      <strong>SSE Stream:</strong>{' '}
                      <span className={`badge ${sseStatus === 'connected' ? 'badge-ok' : 'badge-navy'}`}>
                        {sseStatus}
                      </span>
                    </div>
                    {latestEvent && (
                      <div style={{ marginTop: 8 }}>
                        <div>
                          <strong>Live ETA:</strong>{' '}
                          {latestEvent.eta_seconds !== null
                            ? `${latestEvent.eta_minutes} min (${latestEvent.eta_seconds}s) — estimate`
                            : 'Unavailable'}
                        </div>
                        <div>
                          <strong>Rider Location:</strong>{' '}
                          {latestEvent.rider_location
                            ? `${latestEvent.rider_location.lat}, ${latestEvent.rider_location.lng}`
                            : 'Not available'}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="card">
                <h2>Grounded AI Support Assistant</h2>
                <div className="field">
                  <label>Question</label>
                  <textarea
                    rows={2}
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                  />
                </div>
                <button
                  className="btn btn-navy"
                  onClick={askAiSupport}
                  disabled={!actors || !activeOrder || busy}
                >
                  Ask Support
                </button>
                {supportAnswer && (
                  <div style={{ marginTop: 12, fontSize: 13 }}>
                    <div className="btn-row" style={{ marginBottom: 6 }}>
                      <span className="badge badge-ok">{supportAnswer.mode}</span>
                      <span className="badge badge-navy">{supportAnswer.delay_reason}</span>
                    </div>
                    <p style={{ margin: '6px 0' }}>{supportAnswer.answer}</p>
                    <div className="muted">
                      Tools used: {supportAnswer.tools_used.join(', ') || 'none'}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="card">
              <h2>Live Tracking Timeline (SSE)</h2>
              {events.length === 0 ? (
                <p className="muted">No SSE events yet. Place an order to subscribe.</p>
              ) : (
                <ul className="timeline">
                  {events.map((ev, idx) => (
                    <li key={`${ev.timestamp}-${idx}`}>
                      <strong>{ev.event_type}</strong> — Status: <strong>{ev.status}</strong>
                      <div className="muted">{ev.timestamp}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {tab === 'restaurant' && (
          <div className="card">
            <h2>Restaurant Orders</h2>
            {!actors ? (
              <p className="muted">Start a demo session to view restaurant orders.</p>
            ) : restaurantOrders.length === 0 ? (
              <p className="muted">No orders yet for this synthetic restaurant.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                <thead>
                  <tr>
                    <th>Order ID</th>
                    <th>Status</th>
                    <th>Payment</th>
                    <th>Total</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {restaurantOrders.map((o) => (
                    <tr key={o.id}>
                      <td className="mono">{o.id.slice(0, 8)}...</td>
                      <td><span className="badge badge-navy">{o.status}</span></td>
                      <td>{o.payment_status}</td>
                      <td>₹{o.total.toFixed(2)}</td>
                      <td className="btn-row">
                        <button
                          className="btn btn-navy"
                          disabled={o.status !== 'PLACED' || o.payment_status !== 'captured' || busy}
                          onClick={() => void transitionOrder(o.id, 'ACCEPTED', actors.restaurants[0].token)}
                        >
                          Accept
                        </button>
                        <button
                          className="btn"
                          disabled={o.status !== 'ACCEPTED' || busy}
                          onClick={() => void transitionOrder(o.id, 'READY', actors.restaurants[0].token)}
                        >
                          Mark READY
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </div>
        )}

        {tab === 'rider' && (
          <div className="grid-2">
            <div className="card">
              <h2>Rider Controls & Offers</h2>
              {!actors ? (
                <p className="muted">Start a demo session to act as a synthetic rider.</p>
              ) : (
                <>
                  <div className="btn-row" style={{ marginBottom: 12 }}>
                    <span className="badge badge-navy">
                      Capacity: {riderOrders.filter((o) => o.status === 'READY' || o.status === 'PICKED_UP').length} / {actors.riders[0].capacity}
                    </span>
                    <button className="btn btn-navy" onClick={() => void sendLocationPing()}>
                      Send Location Ping ({riderCoords.lat}, {riderCoords.lng})
                    </button>
                  </div>
                  <h3>Active Offers</h3>
                  {riderOffers.length === 0 ? (
                    <p className="muted">No active pending offers.</p>
                  ) : (
                    riderOffers.map((offer) => {
                      const remaining = Math.max(
                        0,
                        Math.ceil((Date.parse(offer.expires_at) - nowMs) / 1000),
                      );
                      return (
                        <div key={offer.offer_id} className="info-box btn-row" style={{ justifyContent: 'space-between' }}>
                          <div>
                            <div className="mono">Order: {offer.order_id.slice(0, 8)}...</div>
                            <div>Expires in <strong>{remaining}s</strong></div>
                          </div>
                          <button
                            className="btn"
                            disabled={remaining === 0 || busy}
                            onClick={() => void acceptOffer(offer.offer_id)}
                          >
                            Accept Offer
                          </button>
                        </div>
                      );
                    })
                  )}
                </>
              )}
            </div>

            <div className="card">
              <h2>Assigned Orders</h2>
              {riderOrders.length === 0 ? (
                <p className="muted">No assigned orders yet.</p>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                  <thead>
                    <tr>
                      <th>Order</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {riderOrders.map((o) => (
                      <tr key={o.id}>
                        <td className="mono">{o.id.slice(0, 8)}...</td>
                        <td><span className="badge badge-navy">{o.status}</span></td>
                        <td className="btn-row">
                          <button
                            className="btn btn-navy"
                            disabled={o.status !== 'READY' || !actors || busy}
                            onClick={() => actors && void transitionOrder(o.id, 'PICKED_UP', actors.riders[0].token)}
                          >
                            Pick Up
                          </button>
                          <button
                            className="btn"
                            disabled={o.status !== 'PICKED_UP' || !actors || busy}
                            onClick={() => actors && void transitionOrder(o.id, 'DELIVERED', actors.riders[0].token)}
                          >
                            Deliver
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
