import type { NextFunction, Request, Response } from 'express';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** PC agents on the café network may call /api/v1/agent/…; everything else is for this PC only. */
export function isAllowedFromNetwork(remoteAddress: string | undefined, path: string): boolean {
  if (remoteAddress && LOOPBACK.has(remoteAddress)) return true;
  return path.startsWith('/api/v1/agent/') && !path.includes('..');
}

/**
 * The desktop app listens on all interfaces so gaming PCs can reach the agent
 * routes; this keeps the rest of the API (customers, money, logins) off the LAN.
 */
export function lanOnlyAgents(req: Request, res: Response, next: NextFunction) {
  if (isAllowedFromNetwork(req.socket.remoteAddress, req.path)) return next();
  res.status(403).json({ statusCode: 403, message: 'Only SGH PC agents can reach the CRM from the network' });
}
