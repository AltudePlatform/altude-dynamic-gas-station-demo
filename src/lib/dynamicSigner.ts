import {
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getTransactionEncoder,
  signatureBytes,
  verifySignature,
} from '@solana/kit'
import { VersionedTransaction } from '@solana/web3.js'
import type { CreateTransactionResult } from './solana'

type DynamicSigner = {
  signTransaction(transaction: VersionedTransaction, options: { sponsorshipMode: 'off' }): Promise<VersionedTransaction>
}

export async function signWithDynamicWallet(
  { transaction, wallet }: CreateTransactionResult,
  signer: DynamicSigner,
): Promise<string> {
  // Dynamic expects web3.js v1 objects. This wrapper preserves the exact legacy message bytes.
  const walletTransaction = VersionedTransaction.deserialize(Uint8Array.from(getTransactionEncoder().encode(transaction)))
  const walletIndex = walletTransaction.message.staticAccountKeys.findIndex((key) => key.toBase58() === wallet)
  const signed = await signer.signTransaction(walletTransaction, { sponsorshipMode: 'off' })
  const messageBytes = signed.message.serialize()
  if (messageBytes.length !== transaction.messageBytes.length ||
      !messageBytes.every((byte, index) => byte === transaction.messageBytes[index])) {
    throw new Error('Dynamic changed the transaction message; create a new transaction and try again')
  }

  const bytes = signed.signatures[walletIndex]
  if (!bytes || bytes.every((byte) => byte === 0)) {
    throw new Error('Dynamic did not sign with the expected wallet')
  }
  const signature = signatureBytes(bytes)
  if (!await verifySignature(await getPublicKeyFromAddress(wallet), signature, transaction.messageBytes)) {
    throw new Error('Dynamic returned an invalid wallet signature')
  }

  // Keep the original account signature even if the wallet returns only its own.
  return getBase64EncodedWireTransaction({
    ...transaction,
    signatures: { ...transaction.signatures, [wallet]: signature },
  })
}
