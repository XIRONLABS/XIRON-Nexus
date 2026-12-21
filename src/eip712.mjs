// EIP-712 message formats shared by the server and the XIRON NEXUS app.
// Changing anything here changes every signature: keep app and server in sync.
import { keccak256, toUtf8Bytes, TypedDataEncoder } from 'ethers';

export const DAO_CHOICES = ['for', 'against', 'abstain'];
export const DAO_CATEGORIES = ['digital_assets', 'global_stocks', 'quant_strategies', 'real_estate', 'general'];

export const daoDomain = (token) => ({ name: 'XIRON DAO', version: '2', chainId: 56, verifyingContract: token });

export const PROPOSAL_TYPES = {
  Proposal: [
    { name: 'category', type: 'string' }, { name: 'titleEn', type: 'string' }, { name: 'titleKo', type: 'string' },
    { name: 'bodyHash', type: 'bytes32' }, { name: 'snapshotBlock', type: 'uint256' }, { name: 'startsAt', type: 'uint256' },
    { name: 'endsAt', type: 'uint256' }, { name: 'quorumBps', type: 'uint256' }, { name: 'nonce', type: 'uint256' },
  ],
};
export const BALLOT_TYPES = { Ballot: [{ name: 'proposalId', type: 'bytes32' }, { name: 'choice', type: 'uint8' }, { name: 'voter', type: 'address' }] };
export const CANCEL_TYPES = { Cancel: [{ name: 'proposalId', type: 'bytes32' }, { name: 'reason', type: 'string' }] };

export const bodyHash = (bodyEn, bodyKo) => keccak256(toUtf8Bytes(String(bodyEn) + '\u0000' + String(bodyKo)));
export const proposalId = (token, msg) => TypedDataEncoder.hash(daoDomain(token), PROPOSAL_TYPES, msg).toLowerCase();

// Safe{Wallet} transaction (Safe >= 1.3.0)
export const safeDomain = (safe) => ({ chainId: 56, verifyingContract: safe });
export const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' }, { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' }, { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' },
  ],
};
export const safeTxHash = (safe, tx) => TypedDataEncoder.hash(safeDomain(safe), SAFE_TX_TYPES, tx).toLowerCase();

// Signatures for Safe.execTransaction: 65-byte r|s|v each, sorted by owner address ascending.
export function packSafeSignatures(confirmations) {
  return '0x' + [...confirmations]
    .sort((a, b) => (BigInt(a.owner) < BigInt(b.owner) ? -1 : 1))
    .map((c) => String(c.signature).replace(/^0x/, ''))
    .join('');
}
