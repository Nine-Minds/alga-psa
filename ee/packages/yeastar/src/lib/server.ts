// Server-only entry: everything in the default entry plus the HTTP route
// handler. Import this from server code only (the route file under
// server/src/app/api/telephony/yeastar) — the handler pulls the telephony
// ingest services and db code, which must never enter a client bundle.
export * from './index';
export * from './routes/eventsHandler';
