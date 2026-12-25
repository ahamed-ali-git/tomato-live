export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.1.0',
    description:
      'Real-time food delivery dispatch and tracking backend for the India AI Open Round 2 challenge. Currently implementing Milestone 1 (Auth, RBAC, Validation, Error Handling, Health, Docs, and Eval Actors).',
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
  },
} as const;
