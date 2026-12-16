import { getCreateAccountInstruction } from '@solana-program/system'
import {
  AuthorityType,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeAccount3Instruction,
  getSetAuthorityInstruction,
  getTokenSize,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token'
import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase16Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isSignerRole,
  isWritableRole,
  lamports,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Transaction,
} from '@solana/kit'

export type SolanaNetwork = 'devnet' | 'mainnet-beta'

const ALTUDE_API_BASE = 'https://api.altude.so'
const NATIVE_MINT = address('So11111111111111111111111111111111111111112')

export function getTokenMint(): string | undefined {
  return import.meta.env.VITE_TOKEN_MINT || undefined
}

export interface CreateTransactionResult {
  transaction: Transaction
  feePayer: Address
  wallet: Address
}

export async function createAccountTransaction(
  walletPublicKey: string,
  network: SolanaNetwork = 'devnet'
): Promise<CreateTransactionResult> {
  const wallet = address(walletPublicKey)
  const userSigner = createNoopSigner(wallet)
  const mint = getTokenMint()
  const customMint = mint ? address(mint) : undefined
  const config = await getAltudeTransactionData('config', network)
  const feePayer = createNoopSigner(getConfiguredFeePayer(config))
  const newAccount = await generateKeyPairSigner()

  const setCloseAuthority = (owned: Address) => getSetAuthorityInstruction({
    owned,
    owner: userSigner,
    authorityType: AuthorityType.CloseAccount,
    newAuthority: feePayer.address,
  })
  const instructions = [
    getCreateAccountInstruction({
      payer: feePayer,
      newAccount,
      lamports: lamports(2039280n),
      space: getTokenSize(),
      programAddress: TOKEN_PROGRAM_ADDRESS,
    }),
    getInitializeAccount3Instruction({
      account: newAccount.address,
      mint: customMint ?? NATIVE_MINT,
      owner: wallet,
    }),
    setCloseAuthority(newAccount.address),
  ]
  const ata = customMint && await getCreateAssociatedTokenIdempotentInstructionAsync({
    payer: feePayer,
    owner: wallet,
    mint: customMint,
  })

  const lifetime = await getBlockhashLifetime(network)
  // Preserve the legacy wire format expected by the existing relay flow.
  const message = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (tx) => setTransactionMessageFeePayerSigner(feePayer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(lifetime, tx),
    (tx) => appendTransactionMessageInstructions(
      ata ? [...instructions, ata, setCloseAuthority(ata.accounts[1].address)] : instructions,
      tx,
    ),
  )
  const transaction = await partiallySignTransactionMessageWithSigners(message)
  return { transaction, feePayer: feePayer.address, wallet }
}

export async function createTransferTransaction(
  walletPublicKey: string,
  sourceAccount: string,
  destinationAccount: string,
  amountInBaseUnits: string,
  network: SolanaNetwork,
): Promise<CreateTransactionResult> {
  const mintAddress = getTokenMint()
  if (!mintAddress) throw new Error('Set VITE_TOKEN_MINT before sending tokens')
  const mint = address(mintAddress)
  const wallet = address(walletPublicKey)
  const source = address(sourceAccount.trim())
  const destination = address(destinationAccount.trim())
  if (source === destination) throw new Error('Source and destination token accounts must differ')
  if (!/^\d{1,20}$/.test(amountInBaseUnits)) throw new Error('Enter a whole number of base units')
  const amount = BigInt(amountInBaseUnits)
  if (amount === 0n || amount > 0xffffffffffffffffn) throw new Error('Enter an amount between 1 and 2^64 − 1 base units')

  const config = await getAltudeTransactionData('config', network)
  const feePayer = getConfiguredFeePayer(config)
  const rpcUrl = config.RpcUrl ?? config.rpcUrl
  const token = config.Token ?? config.token
  if (typeof rpcUrl !== 'string' || !/^https?:\/\//i.test(rpcUrl) || typeof token !== 'string' || !token) {
    throw new Error('Altude transaction config returned no authenticated RPC endpoint')
  }
  const rpc = createSolanaRpc(rpcUrl, { headers: { Authorization: `Bearer ${token}` } })
  const { value: { decimals } } = await rpc.getTokenSupply(mint, { commitment: 'confirmed' }).send()
  const transfer = getTransferCheckedInstruction({ source, mint, destination, authority: createNoopSigner(wallet), amount, decimals })
  const lifetime = await getBlockhashLifetime(network)
  const message = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (tx) => setTransactionMessageFeePayer(feePayer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(lifetime, tx),
    (tx) => appendTransactionMessageInstructions([transfer], tx),
  )
  return { transaction: compileTransaction(message), feePayer, wallet }
}

export interface AltudeApiResponse {
  success: boolean
  signature: string
  explorerUrl: string
  message: string
}

export interface DecodedTransaction {
  signatures: { publicKey: string; signature: string | null }[]
  feePayer: string
  recentBlockhash: string
  instructions: {
    programId: string
    accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]
    dataRaw: string
    dataUtf8: string
  }[]
  serializedBytes: number
}

export function decodeTransaction(base64Tx: string): DecodedTransaction {
  const raw = getBase64Encoder().encode(base64Tx)
  const tx = getTransactionDecoder().decode(raw)
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
  if (compiled.version !== 'legacy') throw new Error('Expected the demo’s legacy transaction format')
  const message = decompileTransactionMessage(compiled)
  const hex = getBase16Decoder()
  const text = new TextDecoder()

  return {
    signatures: Object.entries(tx.signatures).map(([publicKey, signature]) => ({
      publicKey,
      signature: signature ? hex.decode(signature) : null,
    })),
    feePayer: message.feePayer.address,
    recentBlockhash: compiled.lifetimeToken,
    instructions: message.instructions.map((ix) => ({
      programId: ix.programAddress,
      accounts: (ix.accounts ?? []).map(({ address, role }) => ({
        pubkey: address,
        isSigner: isSignerRole(role),
        isWritable: isWritableRole(role),
      })),
      dataRaw: ix.data ? hex.decode(ix.data) : '',
      dataUtf8: ix.data ? text.decode(Uint8Array.from(ix.data)) : '',
    })),
    serializedBytes: raw.length,
  }
}

export function formatDecodedTransaction(decoded: DecodedTransaction): string {
  const lines: string[] = []

  lines.push(`═══ Decoded Transaction (${decoded.serializedBytes} bytes) ═══`)
  lines.push('')
  lines.push(`Fee Payer: ${decoded.feePayer}`)
  lines.push(`Recent Blockhash: ${decoded.recentBlockhash}`)
  lines.push('')

  lines.push(`── Signatures (${decoded.signatures.length}) ──`)
  for (const sig of decoded.signatures) {
    lines.push(`  Signer: ${sig.publicKey}`)
    lines.push(`  Signature: ${sig.signature ?? '(not yet signed)'}`)
    lines.push('')
  }

  lines.push(`── Instructions (${decoded.instructions.length}) ──`)
  for (let i = 0; i < decoded.instructions.length; i++) {
    const ix = decoded.instructions[i]
    lines.push(`  [${i}] Program: ${ix.programId}`)
    if (ix.accounts.length > 0) {
      lines.push(`      Accounts:`)
      for (const acc of ix.accounts) {
        const flags = [acc.isSigner ? 'signer' : '', acc.isWritable ? 'writable' : ''].filter(Boolean).join(', ')
        lines.push(`        ${acc.pubkey} (${flags || 'read-only'})`)
      }
    }
    lines.push(`      Data (hex): ${ix.dataRaw}`)
    lines.push(`      Data (utf8): ${ix.dataUtf8}`)
    lines.push('')
  }

  return lines.join('\n')
}

function getExplorerUrl(signature: string, network: SolanaNetwork): string {
  if (network === 'mainnet-beta') {
    return `https://solscan.io/tx/${signature}`
  }
  return `https://solscan.io/tx/${signature}?cluster=devnet`
}

function getApiKey(network: SolanaNetwork): string | undefined {
  if (network === 'mainnet-beta') {
    return import.meta.env.VITE_ALTUDE_API_KEY_MAINNET
  }
  return import.meta.env.VITE_ALTUDE_API_KEY_DEVNET
}

export function getAvailableNetworks(): SolanaNetwork[] {
  const networks: SolanaNetwork[] = []
  if (import.meta.env.VITE_ALTUDE_API_KEY_DEVNET) networks.push('devnet')
  if (import.meta.env.VITE_ALTUDE_API_KEY_MAINNET) networks.push('mainnet-beta')
  return networks
}

function getMockSignature(): string {
  return 'mock' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15)
}

function getConfiguredFeePayer(config: Record<string, unknown>): Address {
  const feePayer = config.FeePayer ?? config.feePayer
  if (typeof feePayer !== 'string' || !feePayer) throw new Error('Altude transaction config returned no fee payer')
  return address(feePayer)
}

async function getBlockhashLifetime(network: SolanaNetwork) {
  const recent = await getAltudeTransactionData('blockhash', network)
  const recentBlockhash = recent.Blockhash ?? recent.blockhash
  const lastValidBlockHeight = recent.LastValidBlockHeight ?? recent.lastValidBlockHeight
  if (typeof recentBlockhash !== 'string' || !recentBlockhash ||
      typeof lastValidBlockHeight !== 'number' || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
    throw new Error('Altude blockhash response is missing a valid blockhash lifetime')
  }
  return { blockhash: blockhash(recentBlockhash), lastValidBlockHeight: BigInt(lastValidBlockHeight) }
}

async function getAltudeTransactionData(endpoint: 'config' | 'blockhash', network: SolanaNetwork) {
  const apiKey = getApiKey(network)
  if (!apiKey) {
    throw new Error(`No Altude API key configured for ${network}. Set VITE_ALTUDE_API_KEY_${network === 'mainnet-beta' ? 'MAINNET' : 'DEVNET'} in .env`)
  }

  const response = await fetch(`${ALTUDE_API_BASE}/api/Transaction/${endpoint}`, {
    headers: { 'X-API-Key': apiKey },
  })

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}))
    throw new Error(errorData.detail || errorData.title || `Altude ${endpoint} API error: ${response.status}`)
  }

  const data: unknown = await response.json()
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Altude ${endpoint} returned an invalid response`)
  }
  // JSON object keys are strings; each endpoint's fields are checked before use.
  return data as Record<string, unknown>
}

async function altudeApiCall(
  endpoint: string,
  signedTransaction: string,
  network: SolanaNetwork,
): Promise<Response> {
  const apiKey = getApiKey(network)
  if (!apiKey) {
    throw new Error(`No Altude API key configured for ${network}. Set VITE_ALTUDE_API_KEY_${network === 'mainnet-beta' ? 'MAINNET' : 'DEVNET'} in .env`)
  }

  return fetch(`${ALTUDE_API_BASE}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey,
    },
    body: JSON.stringify({ SignedTransaction: signedTransaction }),
  })
}

export async function createAccount(
  base64Tx: string,
  network: SolanaNetwork = 'devnet'
): Promise<AltudeApiResponse> {
  const apiKey = getApiKey(network)

  if (!apiKey) {
    console.warn(`No Altude API key for ${network} — using mock response`)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const mockSig = getMockSignature()
    return {
      success: true,
      signature: mockSig,
      explorerUrl: getExplorerUrl(mockSig, network),
      message: `Account created on ${network} (mocked — add VITE_ALTUDE_API_KEY_${network === 'mainnet-beta' ? 'MAINNET' : 'DEVNET'} for real API)`,
    }
  }

  try {
    const response = await altudeApiCall('/api/Account/create', base64Tx, network)

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}))
      throw new Error(errorData.detail || errorData.title || `Altude API error: ${response.status}`)
    }

    const data = await response.json()
    const signature = data.Signature || data.signature || ''

    if (!signature) {
      throw new Error('Altude API returned no transaction signature — account creation may have failed')
    }

    return {
      success: true,
      signature,
      explorerUrl: getExplorerUrl(signature, network),
      message: `Account created successfully on ${network}`,
    }
  } catch (error) {
    console.error('Altude create account error:', error)
    throw new Error(
      error instanceof Error ? error.message : 'Failed to create account via Altude'
    )
  }
}

export async function sendTransaction(
  base64Tx: string,
  network: SolanaNetwork = 'devnet'
): Promise<AltudeApiResponse> {
  const apiKey = getApiKey(network)

  if (!apiKey) {
    console.warn(`No Altude API key for ${network} — using mock response`)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const mockSig = getMockSignature()
    return {
      success: true,
      signature: mockSig,
      explorerUrl: getExplorerUrl(mockSig, network),
      message: `Transaction sent on ${network} (mocked — add VITE_ALTUDE_API_KEY_${network === 'mainnet-beta' ? 'MAINNET' : 'DEVNET'} for real API)`,
    }
  }

  try {
    const response = await altudeApiCall('/api/Transaction/send', base64Tx, network)

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}))
      throw new Error(errorData.detail || errorData.title || `Altude API error: ${response.status}`)
    }

    const data = await response.json()
    const signature = data.Signature || data.signature || ''

    if (!signature) {
      const message = data.Message ?? data.message
      throw new Error(typeof message === 'string' && message ? message : 'Altude returned no transaction signature. Check the transaction status before trying again.')
    }

    return {
      success: true,
      signature,
      explorerUrl: getExplorerUrl(signature, network),
      message: `Transaction sent successfully on ${network}`,
    }
  } catch (error) {
    console.error('Altude send transaction error:', error)
    throw new Error(
      error instanceof Error ? error.message : 'Failed to send transaction via Altude'
    )
  }
}
