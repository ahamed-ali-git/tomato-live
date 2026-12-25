export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.1.0',
    description:
      'Real-time food delivery dispatch and tracking backend for the India AI Open Round 2 challenge. Milestones 1–4 complete: Auth, RBAC, Eval Actors, Idempotent Orders, State Machine, Transactional Outbox, Signed Payment Webhooks, Redis GEO, BullMQ Dispatch, Atomic Offer Acceptance, Real-Time SSE Tracking, Haversine ETA, and Grounded AI Support.',
  },
  servers: [{ url: 'http://localhost:3000', description: 'Local development server' }],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Request validation failed' },
              details: { type: 'array', items: { type: 'object' } },
              requestId: { type: 'string' },
            },
            required: ['code', 'message'],
          },
        },
      },
      EvalActorsRequest: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 500, example: 10 },
          restaurants: { type: 'integer', minimum: 0, maximum: 100, example: 2 },
          customers: { type: 'integer', minimum: 0, maximum: 500, example: 10 },
          near: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number', example: 12.9716 },
              lng: { type: 'number', example: 77.5946 },
            },
          },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 20, example: 2 },
        },
      },
      EvalActorsResponse: {
        type: 'object',
        properties: {
          riders: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
                capacity: { type: 'integer', example: 2 },
              },
            },
          },
          restaurants: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
              },
            },
          },
          customers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check',
        tags: ['System'],
        responses: {
          '200': { description: 'Service and dependencies healthy' },
          '503': { description: 'Service degraded (dependency unreachable)' },
        },
      },
    },
    '/health/ready': {
      get: {
        summary: 'Readiness check (PostgreSQL & Redis)',
        tags: ['System'],
        responses: {
          '200': { description: 'Service ready to accept traffic' },
          '503': { description: 'One or more dependencies unavailable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a new user (customer, restaurant, rider)',
        description:
          'Public registration is restricted to customer, restaurant, and rider roles. Admin accounts must be provisioned via the CLI script (npm run admin:create).',
        tags: ['Auth'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                  riderCapacity: { type: 'integer', minimum: 1, maximum: 20 },
                  restaurant: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      address: { type: 'string' },
                      lat: { type: 'number' },
                      lng: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'User created with JWT token' },
          '400': { description: 'Validation error' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive a JWT access token',
        tags: ['Auth'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Authenticated' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        summary: 'Get currently authenticated actor claims',
        tags: ['Auth'],
        security: [{ BearerAuth: [] }],
        responses: {
          '200': { description: 'Current actor' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
    '/api/auth/admin/check': {
      get: {
        summary: 'RBAC check requiring admin role',
        tags: ['Auth'],
        security: [{ BearerAuth: [] }],
        responses: {
          '200': { description: 'Authorized admin' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/auth/actors/{ownerId}/profile': {
      get: {
        summary: 'Ownership check endpoint (owner or admin)',
        tags: ['Auth'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'ownerId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Authorized owner or admin' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Provision evaluation riders, restaurants, and customers with JWT tokens',
        description:
          'No authentication header required. Enabled only when ENABLE_EVAL_ACTORS=true.',
        tags: ['Evaluation'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/EvalActorsRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Actors provisioned',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EvalActorsResponse' },
              },
            },
          },
          '400': { description: 'Validation error' },
          '403': { description: 'Evaluation hook disabled' },
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create a new order (idempotent)',
        description:
          'Requires customer JWT and Idempotency-Key header. Scoped by (actor_id, endpoint, idempotency_key) inside a PostgreSQL transaction using pg_advisory_xact_lock + UNIQUE constraint. Same key & same body replays original order (x-idempotent-replay: true); same key & different body returns 409 CONFLICT. Canonical schema validates restaurant existence, item quantities, exact total in paise, and delivery coordinates.',
        tags: ['Orders'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string', minLength: 1, maxLength: 200 },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items', 'total', 'delivery_address', 'delivery_lat', 'delivery_lng'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: {
                    type: 'array',
                    minItems: 1,
                    items: {
                      type: 'object',
                      required: ['name', 'quantity', 'unit_price'],
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer', minimum: 1 },
                        unit_price: { type: 'number', example: 250.0 },
                      },
                    },
                  },
                  total: { type: 'number', example: 299.5 },
                  delivery_address: { type: 'string' },
                  delivery_lat: { type: 'number', example: 12.9716 },
                  delivery_lng: { type: 'number', example: 77.5946 },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created (or replayed from idempotency record)' },
          '400': { description: 'Validation error or missing Idempotency-Key or total mismatch' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Only customers can create orders' },
          '404': { description: 'Restaurant not found' },
          '409': { description: 'Idempotency-Key reused with a different request payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Retrieve an order by ID',
        description:
          'Accessible only to the owning customer, owning restaurant, assigned rider, or admin.',
        tags: ['Orders'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Order details' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status',
        description:
          'Legal lifecycle: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED. Cancellation rules: customer may cancel PLACED; owning restaurant may cancel PLACED or ACCEPTED; admin may cancel any non-terminal state. ACCEPTED requires verified payment (payment_status = captured). READY atomically inserts a dispatch intent into dispatch_outbox. Uses SELECT ... FOR UPDATE row-level locking and appends to order_events.',
        tags: ['Orders'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Order status updated' },
          '400': { description: 'Validation error' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden for actor/role' },
          '404': { description: 'Order not found' },
          '409': { description: 'Illegal transition, terminal state, or unpaid order acceptance' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Receive signed payment webhook events',
        description:
          'Verifies HMAC-SHA256 over "<timestamp>.<raw_request_body>" using PAYMENT_WEBHOOK_SECRET and constant-time comparison. Enforces replay window via PAYMENT_WEBHOOK_TOLERANCE_SECONDS (default 300s). Deduplicates event IDs via UNIQUE constraint on payments.event_id and validates exact amount match in paise.',
        tags: ['Payments'],
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=<hex_hmac_sha256>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_123' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', example: 299.5 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Payment webhook processed' },
          '400': { description: 'Validation error or amount mismatch' },
          '401': { description: 'Missing, malformed, forged, or expired signature' },
          '404': { description: 'Order not found' },
          '409': { description: 'Duplicate event ID or order already paid' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Update rider live location (Redis GEO)',
        description:
          'Owning rider only. Stores coordinates in Redis GEO (riders:geo) with atomic Lua stale-update protection via rider:last_seen. Riders silent for RIDER_OFFLINE_SECONDS (default 60s) are excluded from dispatch.',
        tags: ['Riders'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', example: 12.9716 },
                  lng: { type: 'number', example: 77.5946 },
                  timestamp: {
                    type: 'number',
                    description: 'Optional unix timestamp (seconds or ms) for stale-ping rejection',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Location processed (accepted or marked stale)' },
          '400': { description: 'Invalid coordinates' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden (not owning rider)' },
          '404': { description: 'Rider not found' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'Get active non-expired dispatch offers for the rider',
        description: 'Owning rider only. Returns pending offers where expires_at > NOW().',
        tags: ['Riders'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                          expires_at: { type: 'string', format: 'date-time' },
                          status: { type: 'string', example: 'pending' },
                          dispatch_attempt: { type: 'integer', example: 1 },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a pending dispatch offer',
        description:
          'Owning rider only. Uses strict lock ordering (orders -> offers -> riders -> assignments) inside a PostgreSQL transaction to guarantee zero double assignments and enforce active_load <= capacity. Repeated acceptance by the winning rider is idempotent.',
        tags: ['Riders'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'offerId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned (or idempotent replay)' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden (not owning rider)' },
          '404': { description: 'Offer or order not found' },
          '409': { description: 'Offer expired, order not READY, already assigned, or rider full/offline' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Subscribe to real-time order tracking via SSE',
        description:
          'Owning customer only via Authorization Bearer JWT (never query params). Uses Redis Pub/Sub ref-counted fanout and sends an immediate PostgreSQL order snapshot upon connect/reconnect. Events: order.snapshot, order.status_changed, order.rider_assigned, rider.location_updated, order.eta_updated, rider.offline, order.delivered, order.cancelled.',
        tags: ['Tracking'],
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': { description: 'text/event-stream SSE connection established' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden (not owning customer)' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI customer support assistant',
        description:
          'Answers questions about the authenticated customer order using read-only, ownership-enforced tools (get_order_status, get_rider_location, get_order_eta, get_order_timeline, get_delay_reason). Uses Gemini function calling when GEMINI_API_KEY is configured, and falls back to a clearly marked deterministic_fallback mode grounded in real PostgreSQL/Redis data on missing key or provider failure.',
        tags: ['Support'],
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', example: 'Where is my order?' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Grounded support response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    order_id: { type: 'string', format: 'uuid' },
                    answer: { type: 'string' },
                    order_status: { type: 'string' },
                    delay_reason: {
                      type: 'string',
                      enum: [
                        'PAYMENT_PENDING',
                        'RESTAURANT_PREPARING',
                        'RIDER_NOT_ASSIGNED',
                        'RIDER_OFFLINE',
                        'DELIVERY_IN_PROGRESS',
                        'NO_DELAY_DETECTED',
                        'UNKNOWN',
                      ],
                    },
                    eta_seconds: { type: 'integer', nullable: true },
                    evidence: { type: 'array', items: { type: 'string' } },
                    data_timestamp: { type: 'string', format: 'date-time' },
                    mode: { type: 'string', enum: ['llm_tool_calling', 'deterministic_fallback'] },
                    tools_used: { type: 'array', items: { type: 'string' } },
                    fallback_reason: { type: 'string' },
                  },
                },
              },
            },
          },
          '400': { description: 'Validation error' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Forbidden (not owning customer)' },
          '404': { description: 'Order not found' },
        },
      },
    },
  },
} as const;
