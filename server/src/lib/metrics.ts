import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const metrics = {
  connections: new client.Gauge({
    name: 'inkwell_ws_connections',
    help: 'Open WebSocket connections on this instance',
    registers: [registry],
  }),
  rooms: new client.Gauge({
    name: 'inkwell_rooms_loaded',
    help: 'Documents currently loaded in memory on this instance',
    registers: [registry],
  }),
  messagesIn: new client.Counter({
    name: 'inkwell_ws_messages_in_total',
    help: 'WebSocket messages received, by type',
    labelNames: ['type'] as const,
    registers: [registry],
  }),
  rejectedUpdates: new client.Counter({
    name: 'inkwell_rejected_updates_total',
    help: 'Document updates dropped, by reason',
    labelNames: ['reason'] as const,
    registers: [registry],
  }),
  persistFlushSeconds: new client.Histogram({
    name: 'inkwell_persist_flush_seconds',
    help: 'Time to write a batch of updates to Postgres',
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 1],
    registers: [registry],
  }),
  compactions: new client.Counter({
    name: 'inkwell_compactions_total',
    help: 'Update-log compactions performed',
    registers: [registry],
  }),
  roomLoadSeconds: new client.Histogram({
    name: 'inkwell_room_load_seconds',
    help: 'Time to load a document into memory',
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2],
    registers: [registry],
  }),
};
