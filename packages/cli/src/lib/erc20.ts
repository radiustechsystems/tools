/**
 * Token arguments and balance reads for the wallet commands, on top of `radius-sdk/client`.
 * A token argument is either the symbol `SBC` (the configured SBC contract, 6 decimals known up
 * front) or any 0x address, whose decimals and symbol the SDK reads on-chain when needed.
 */
import { formatUnits, isAddress, maxUint256, type Address, type Hex } from 'viem';
import { getBalance } from 'viem/actions';
import { resolveNetwork, SBC, type PaymentNetwork } from 'radius-sdk';
import type { BalanceClient, BalanceToken, TokenAmount, TokenInput, TokenTransfer } from 'radius-sdk/client';
import { getTokenMetadata, getBalances, getAggregateBalance, getTokenBalance, getTransfers } from 'radius-sdk/client';
import { formatUsd } from './format.js';
import type { ResolvedConfig } from '../types.js';

/** The configured SBC contract as a balance/ERC-20 token: `--sbc` / `RADIUS_SBC_ADDRESS`, else the canonical address. */
export function sbcToken(cfg: ResolvedConfig): BalanceToken {
  return { address: cfg.sbcAddress ?? SBC.address, symbol: SBC.symbol, decimals: SBC.decimals, convertible: true };
}

/** `SBC` (any case) or a 0x token address. */
export function parseTokenArg(cfg: ResolvedConfig, arg: string): TokenInput {
  const trimmed = arg.trim();
  if (trimmed.toUpperCase() === 'SBC') return sbcToken(cfg);
  if (isAddress(trimmed)) return trimmed as Address;
  throw new Error(`Token must be SBC or a 0x contract address, got: ${arg}`);
}

/**
 * A display amount like `1.5` (parsed with the token's decimals by the SDK). With `allowMax`, `max` is the
 * unlimited amount; only `wallet approve` accepts it, since a transfer of 2^256-1 can only revert or burn gas.
 */
export function parseAmountArg(arg: string, { allowMax = false }: { allowMax?: boolean } = {}): TokenAmount {
  const trimmed = arg.trim();
  if (trimmed.toLowerCase() === 'max') {
    if (allowMax) return maxUint256;
    throw new Error(`Amount must be a decimal number like 1.5 ("max" is only for wallet approve), got: ${arg}`);
  }
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(
      `Amount must be a decimal number like 1.5${allowMax ? ' (or "max" for an unlimited approval)' : ''}, got: ${arg}`,
    );
  }
  return trimmed;
}

/** Symbol and decimals of a token argument, read on-chain for a bare address. */
export async function describeToken(client: BalanceClient, token: TokenInput): Promise<BalanceToken> {
  if (typeof token !== 'string') return token;
  const { address, symbol, decimals } = await getTokenMetadata(client, { token });
  return { address, symbol, decimals };
}

export interface BalanceReport {
  address: Address;
  /** The preset the balances were read on. */
  network: string;
  /** The network's payment asset (SBC on Radius, USDC on Base, OUSD on Tempo), in display units. */
  asset: { symbol: string; address: Address; formatted: string; atomic: string; error: string | null };
  /**
   * The chain's native coin, or null where it has none (Tempo). On Radius, native RUSD only
   * (what the EVM `BALANCE` opcode sees), with `aggregateWei` being what `eth_getBalance`
   * reports: native plus convertible SBC. Elsewhere `wei` and `aggregateWei` are the same read.
   */
  native: { symbol: string; formatted: string; wei: string; aggregateWei: string; source: 'evm' | 'derived' | 'aggregate' } | null;
  /** What the account can spend in USD: native RUSD plus SBC on Radius, the asset alone elsewhere. */
  totalUsd: number;
}

/**
 * The network's asset and native balances kept apart. On Radius `eth_getBalance` already counts
 * SBC 1:1, so the SDK's `getBalances` is what keeps the total from double counting; if the SBC
 * read fails the aggregate is reported as RUSD, as `eth_getBalance` would, with the error
 * attached. On other chains the asset is a plain ERC-20 read and the native coin a plain
 * `eth_getBalance`, left out on a chain without one.
 */
export async function readBalances(client: BalanceClient, cfg: ResolvedConfig, address: Address): Promise<BalanceReport> {
  // `--sbc` names the SBC contract on Radius; other networks keep their own asset.
  const network = resolveNetwork(cfg.network, { rpcUrl: cfg.rpcUrl });
  if (network.radius) return readRadiusBalances(client, cfg, network, address);
  const { symbol, decimals } = network.asset;
  const token: BalanceToken = { address: network.asset.address, symbol, decimals, convertible: false };
  const [asset, wei] = await Promise.all([
    getTokenBalance(client, { address, token }).then(
      (t) => ({ symbol, address: token.address, formatted: t.formatted, atomic: t.atomic.toString(), error: null }),
      (e: unknown) => ({ symbol, address: token.address, formatted: '0', atomic: '0', error: e instanceof Error ? e.message : String(e) }),
    ),
    network.nativeBalance ? getBalance(client, { address }) : Promise.resolve(null),
  ]);
  const native =
    wei === null
      ? null
      : { symbol: network.chain.nativeCurrency.symbol, formatted: formatUnits(wei, network.chain.nativeCurrency.decimals), wei: wei.toString(), aggregateWei: wei.toString(), source: 'aggregate' as const };
  return { address, network: network.name, asset, native, totalUsd: Number(asset.formatted) };
}

async function readRadiusBalances(client: BalanceClient, cfg: ResolvedConfig, network: PaymentNetwork, address: Address): Promise<BalanceReport> {
  const token = sbcToken(cfg);
  const symbol = network.chain.nativeCurrency.symbol;
  try {
    const { native, tokens, totalFormatted } = await getBalances(client, { address, tokens: [token] });
    const sbc = tokens[0];
    return {
      address,
      network: network.name,
      asset: { symbol: sbc.symbol, address: token.address, formatted: sbc.formatted, atomic: sbc.atomic.toString(), error: null },
      native: { symbol, formatted: native.rawFormatted, wei: native.raw.toString(), aggregateWei: native.aggregate.toString(), source: native.rawSource },
      totalUsd: Number(totalFormatted),
    };
  } catch (e) {
    const aggregate = await getAggregateBalance(client, { address });
    const rusd = formatUnits(aggregate, cfg.chain.nativeCurrency.decimals);
    return {
      address,
      network: network.name,
      asset: { symbol: token.symbol, address: token.address, formatted: '0', atomic: '0', error: e instanceof Error ? e.message : String(e) },
      native: { symbol, formatted: rusd, wei: aggregate.toString(), aggregateWei: aggregate.toString(), source: 'aggregate' },
      totalUsd: Number(rusd),
    };
  }
}

/** One line per asset, the native coin's left out on a chain without one. */
export function formatBalanceLines(report: BalanceReport): string[] {
  // Only the first line of the error: viem's are multi-line (URL, request body) and would break the one-line-per-asset layout.
  const asset = report.asset.error ? `unavailable (${report.asset.error.split('\n')[0]})` : `${formatUsd(report.asset.formatted)} ${report.asset.symbol}`;
  // Labels end in a colon and pad to the longest, so the amounts line up.
  const width = Math.max(report.asset.symbol.length, report.native?.symbol.length ?? 0, 'Total'.length) + 1;
  const label = (name: string) => `${name}:`.padEnd(width);
  return [
    `Address: ${report.address}`,
    `${label(report.asset.symbol)} ${asset}`,
    ...(report.native ? [`${label(report.native.symbol)} ${formatUsd(report.native.formatted)} ${report.native.symbol}`] : []),
    `${label('Total')} ${formatUsd(report.totalUsd)} USD`,
  ];
}

/** Which side(s) of a `Transfer` to match. From `--from` / `--to`, else both directions of `address`. */
export interface TransferSides {
  from?: Address;
  to?: Address;
  /** Match transfers sent or received by this address (two queries, merged). */
  address?: Address;
}

/** The `{from, to}` filters a side selection expands to: one for explicit sides, two for `address`, one empty for everything. */
export function transferFilters(sides: TransferSides): { from?: Address; to?: Address }[] {
  if (sides.from || sides.to) return [{ from: sides.from, to: sides.to }];
  if (sides.address) return [{ from: sides.address }, { to: sides.address }];
  return [{}];
}

export interface TransferRow {
  token: Address;
  symbol: string;
  from: Address;
  to: Address;
  amount: string;
  amountWei: string;
  transactionHash: Hex;
  blockNumber: string;
  logIndex: number;
}

export function toTransferRow(t: TokenTransfer, token: BalanceToken): TransferRow {
  return {
    token: t.token,
    symbol: token.symbol,
    from: t.from,
    to: t.to,
    amount: formatUnits(t.amount, token.decimals),
    amountWei: t.amount.toString(),
    transactionHash: t.transactionHash,
    blockNumber: t.blockNumber.toString(),
    logIndex: t.logIndex,
  };
}

/** Dedupe (a self-transfer matches both directions) and order by block, then log index. */
export function sortTransfers(transfers: TokenTransfer[]): TokenTransfer[] {
  const seen = new Set<string>();
  const unique = transfers.filter((t) => {
    const key = `${t.transactionHash}:${t.logIndex}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

export interface ListTransfersOptions extends TransferSides {
  token: TokenInput;
  fromBlock?: bigint;
  toBlock?: bigint;
}

/** `Transfer` logs of a token over a block range, one `eth_getLogs` per side filter, merged. */
export async function listTransfers(client: BalanceClient, opts: ListTransfersOptions): Promise<TokenTransfer[]> {
  const results = await Promise.all(
    transferFilters(opts).map((f) => getTransfers(client, { token: opts.token, ...f, fromBlock: opts.fromBlock, toBlock: opts.toBlock })),
  );
  return sortTransfers(results.flat());
}
