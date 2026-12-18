import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getPublicKeyFromAddress, verifySignature } from '@solana/kit'
import { Keypair } from '@solana/web3.js'
import { createServer } from 'vite'

const sponsor = (await Keypair.fromSeed(new Uint8Array(32).fill(1))).publicKey.toBase58()
const wallet = await Keypair.fromSeed(new Uint8Array(32).fill(2))
const walletAddress = wallet.publicKey.toBase58()
const blockhash = (await Keypair.fromSeed(new Uint8Array(32).fill(3))).publicKey.toBase58()
const customMint = (await Keypair.fromSeed(new Uint8Array(32).fill(4))).publicKey.toBase58()
const destination = (await Keypair.fromSeed(new Uint8Array(32).fill(5))).publicKey.toBase58()

for (const mint of ['', customMint]) {
  test(mint ? 'custom mint signs with ATA instructions' : 'native mint signs without ATA instructions', async (t) => {
    const server = await createServer({
      configFile: false,
      envDir: false,
      cacheDir: 'node_modules/.vite-solana-tests',
      optimizeDeps: { noDiscovery: true },
      define: {
        'import.meta.env.VITE_ALTUDE_API_KEY_DEVNET': JSON.stringify('devnet-test-key'),
        'import.meta.env.VITE_TOKEN_MINT': JSON.stringify(mint),
      },
      server: { middlewareMode: true, ws: false },
    })
    t.after(() => server.close())
    const { createAccountTransaction, decodeTransaction } = await server.ssrLoadModule('/src/lib/solana.ts')
    const { signWithDynamicWallet } = await server.ssrLoadModule('/src/lib/dynamicSigner.ts')
    const requests = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(options.headers['X-API-Key'], 'devnet-test-key')
      requests.push(new URL(url).pathname)
      return Response.json(url.endsWith('/config') ? { FeePayer: sponsor } : { blockhash, lastValidBlockHeight: 123 })
    })

    const result = await createAccountTransaction(walletAddress)
    assert.deepEqual(requests, ['/api/Transaction/config', '/api/Transaction/blockhash'])
    const ephemeral = Object.keys(result.transaction.signatures).find((key) => key !== sponsor && key !== walletAddress)
    const localSignature = result.transaction.signatures[ephemeral]
    assert.ok(localSignature)
    assert.ok(await verifySignature(await getPublicKeyFromAddress(ephemeral), localSignature, result.transaction.messageBytes))

    const encoded = await signWithDynamicWallet(result, {
      async signTransaction(tx, options) {
        assert.equal(tx.version, 'legacy')
        assert.equal(options.sponsorshipMode, 'off')
        // Some wallets return only their own signature.
        tx.signatures.forEach((signature) => signature.fill(0))
        await tx.sign([wallet])
        return tx
      },
    })
    const decoded = decodeTransaction(encoded)
    const signatures = Object.fromEntries(decoded.signatures.map((s) => [s.publicKey, s.signature]))
    assert.equal(decoded.feePayer, sponsor)
    assert.equal(decoded.recentBlockhash, blockhash)
    assert.equal(signatures[sponsor], null)
    assert.equal(signatures[ephemeral], Buffer.from(localSignature).toString('hex'))
    assert.match(signatures[walletAddress], /^[a-f0-9]{128}$/)
    assert.deepEqual(decoded.instructions.map((ix) => ix.dataRaw.slice(0, 2)), mint
      ? ['00', '12', '06', '01', '06']
      : ['00', '12', '06'])
    assert.equal(decoded.instructions[1].accounts[1].pubkey, mint || 'So11111111111111111111111111111111111111112')
    if (mint) assert.equal(decoded.instructions[3].accounts[1].pubkey, decoded.instructions[4].accounts[0].pubkey)

    await assert.rejects(signWithDynamicWallet(result, {
      async signTransaction(tx) { return tx },
    }), /did not sign/)
    await assert.rejects(signWithDynamicWallet(result, {
      async signTransaction(tx) {
        await tx.sign([wallet])
        const signature = tx.signatures[tx.message.staticAccountKeys.findIndex((key) => key.equals(wallet.publicKey))]
        signature[0] ^= 1
        return tx
      },
    }), /invalid wallet signature/)
    await assert.rejects(signWithDynamicWallet(result, {
      async signTransaction(tx) {
        tx.message.recentBlockhash = sponsor
        await tx.sign([wallet])
        return tx
      },
    }), /changed the transaction message/)
  })
}

test('send relays only a newly signed mint-checked transfer with the exact base-unit amount', async (t) => {
  const server = await createServer({
    configFile: false,
    envDir: false,
    cacheDir: 'node_modules/.vite-solana-tests',
    optimizeDeps: { noDiscovery: true },
    define: {
      'import.meta.env.VITE_ALTUDE_API_KEY_DEVNET': JSON.stringify('devnet-test-key'),
      'import.meta.env.VITE_TOKEN_MINT': JSON.stringify(customMint),
    },
    server: { middlewareMode: true, ws: false },
  })
  t.after(() => server.close())
  const { createTransferTransaction, decodeTransaction, sendTransaction } = await server.ssrLoadModule('/src/lib/solana.ts')
  const { signWithDynamicWallet } = await server.ssrLoadModule('/src/lib/dynamicSigner.ts')
  const requests = []
  const submitted = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname
    requests.push(path)
    const headers = new Headers(options.headers)
    if (path === '/rpc') {
      assert.equal(headers.get('Authorization'), 'Bearer test-token')
      const request = JSON.parse(options.body)
      assert.equal(request.method, 'getTokenSupply')
      assert.equal(request.params[0], customMint)
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { context: { slot: 1 }, value: { decimals: 6 } } })
    }
    assert.equal(headers.get('X-API-Key'), 'devnet-test-key')
    if (path.endsWith('/config')) return Response.json({ FeePayer: sponsor, RpcUrl: 'https://example.test/rpc', Token: 'test-token' })
    if (path.endsWith('/blockhash')) return Response.json({ Blockhash: blockhash, LastValidBlockHeight: 123 })
    assert.equal(path, '/api/Transaction/send')
    submitted.push(JSON.parse(options.body).SignedTransaction)
    return Response.json({ Signature: '', Message: 'Altude rejected this transfer' })
  })

  const source = (await Keypair.fromSeed(new Uint8Array(32).fill(6))).publicKey.toBase58()
  for (const amount of ['0', '1.1', '18446744073709551616']) {
    await assert.rejects(createTransferTransaction(walletAddress, source, destination, amount, 'devnet'), /base units/)
  }
  await assert.rejects(createTransferTransaction(walletAddress, source, source, '1', 'devnet'), /must differ/)
  assert.deepEqual(requests, [])

  const result = await createTransferTransaction(walletAddress, source, destination, '9007199254740993', 'devnet')
  const signed = await signWithDynamicWallet(result, {
    async signTransaction(tx) { await tx.sign([wallet]); return tx },
  })
  await assert.rejects(sendTransaction(signed, 'devnet'), /Altude rejected this transfer/)
  assert.deepEqual(requests, ['/api/Transaction/config', '/rpc', '/api/Transaction/blockhash', '/api/Transaction/send'])
  const decoded = decodeTransaction(submitted[0])
  assert.equal(decoded.feePayer, sponsor)
  assert.equal(decoded.recentBlockhash, blockhash)
  assert.equal(decoded.instructions.length, 1)
  const [instruction] = decoded.instructions
  assert.equal(instruction.programId, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
  assert.deepEqual(instruction.accounts.map(({ pubkey }) => pubkey), [source, customMint, destination, walletAddress])
  assert.deepEqual(instruction.accounts.map(({ isSigner }) => isSigner), [false, false, false, true])
  assert.equal(instruction.dataRaw, '0c010000000000200006')
  assert.deepEqual(decoded.signatures.map(({ publicKey }) => publicKey), [sponsor, walletAddress])
  assert.equal(decoded.signatures[0].signature, null)
  assert.match(decoded.signatures[1].signature, /^[a-f0-9]{128}$/)
})
