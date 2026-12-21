import type { GatewayConfig } from './config.js';
export function normalizeJid(jid: string): string { return jid.trim().toLowerCase().replace(/^\+/, '').replace(/\s/g, ''); }
export function isAllowedDm(jid: string, config: GatewayConfig): boolean { return config.ownerJids.some((allowed) => normalizeJid(allowed) === normalizeJid(jid)); }
export function isAllowedGroup(jid: string, config: GatewayConfig): boolean { return config.groups.some((g) => normalizeJid(g.jid) === normalizeJid(jid)); }
