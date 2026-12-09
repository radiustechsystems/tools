#!/usr/bin/env tsx
/**
 * generate-api-catalog.ts
 *
 * Writes public/.well-known/api-catalog, the API catalog of RFC 9727: a linkset (RFC 9264) that names
 * the APIs Radius runs and links each to its documentation. Every page response already advertises it
 * (`Link: </.well-known/api-catalog>; rel="api-catalog"`), so agents that follow the header find the
 * Merchant Console's MCP server, the x402 facilitators and the RPC endpoints instead of a 404.
 *
 * The URLs come from docs/constants.ts, so the catalog never disagrees with the pages. The file is
 * gitignored; public/_headers gives it its media type.
 *
 * Usage: part of prebuild (`pnpm build`), or `pnpm generate-api-catalog`.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAINNET_RPC_URL,
  PLATFORM_MCP_URL,
  RADIUS_FACILITATOR_MAINNET_URL,
  RADIUS_FACILITATOR_TESTNET_URL,
  TESTNET_RPC_URL,
} from '../docs/constants.js';

const PROJECT_ROOT = join(import.meta.dirname, '..');
const OUT_FILE = join(PROJECT_ROOT, 'public', '.well-known', 'api-catalog');
const DOCS_BASE_URL = (process.env.SITE_BASE_URL ?? 'https://docs.radiustech.xyz').replace(/\/$/, '');

type Link = { href: string; type?: string; title?: string };
type LinkContext = { anchor: string } & Record<string, Link[] | string>;

/** A page's HTML and Markdown versions, as `service-doc` targets. */
function docs(path: string, title: string): Link[] {
  return [
    { href: `${DOCS_BASE_URL}${path}`, type: 'text/html', title },
    { href: `${DOCS_BASE_URL}${path}.md`, type: 'text/markdown', title },
  ];
}

const apis: LinkContext[] = [
  {
    anchor: PLATFORM_MCP_URL,
    'service-doc': docs('/merchant-console/agents', 'Radius Merchant Console: manage with an agent (MCP server)'),
  },
  {
    anchor: RADIUS_FACILITATOR_MAINNET_URL,
    'service-doc': docs('/reference/facilitator-api', 'x402 facilitator API (Radius Network)'),
    status: [{ href: `${RADIUS_FACILITATOR_MAINNET_URL}/health` }],
  },
  {
    anchor: RADIUS_FACILITATOR_TESTNET_URL,
    'service-doc': docs('/reference/facilitator-api', 'x402 facilitator API (Radius Testnet)'),
    status: [{ href: `${RADIUS_FACILITATOR_TESTNET_URL}/health` }],
  },
  {
    anchor: MAINNET_RPC_URL,
    'service-doc': docs('/reference/json-rpc', 'JSON-RPC (Radius Network)'),
  },
  {
    anchor: TESTNET_RPC_URL,
    'service-doc': docs('/reference/json-rpc', 'JSON-RPC (Radius Testnet)'),
  },
  {
    // This site sells its own pages to agents through a Merchant Console policy; pricing.md is its price list.
    anchor: `${DOCS_BASE_URL}/`,
    'service-doc': docs('/merchant-console', 'Radius Merchant Console'),
    describedby: [{ href: `${DOCS_BASE_URL}/pricing.md`, type: 'text/markdown', title: 'pricing.md' }],
  },
];

const catalog = {
  linkset: [
    {
      anchor: `${DOCS_BASE_URL}/.well-known/api-catalog`,
      item: apis.map(({ anchor }) => ({ href: anchor })),
    },
    ...apis,
  ],
};

mkdirSync(join(PROJECT_ROOT, 'public', '.well-known'), { recursive: true });
writeFileSync(OUT_FILE, `${JSON.stringify(catalog, null, 2)}\n`, 'utf-8');
console.log(`  ✓  api-catalog written with ${apis.length} APIs`);
