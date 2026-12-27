// A synthetic Cloudflare Access team: a certificate endpoint and a signed assertion
// for the local server. The key exists only in memory for one validation run.

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

export async function startAccess(tls?: { cert: Bun.BunFile; key: Bun.BunFile }) {
  const audience = "syntheticaudience"
  const kid = "synthetic-validation"
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )
  const { n, e } = await crypto.subtle.exportKey("jwk", publicKey)
  const keys = { keys: [{ kid, kty: "RSA", alg: "RS256", use: "sig", n, e }] }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    fetch: (request) => new URL(request.url).pathname === "/cdn-cgi/access/certs"
      ? Response.json(keys)
      : new Response(null, { status: 404 }),
  })
  const issuer = tls ? `https://localhost:${server.port}` : server.url.origin
  async function issue(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000)
    const signed = `${encode({ alg: "RS256", kid, typ: "JWT", ...header })}.${encode({
      iss: issuer, aud: [audience], iat: now, nbf: now, exp: now + 3600, email: "owner@example.invalid", type: "app",
      ...claims,
    })}`
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(signed))
    return `${signed}.${Buffer.from(signature).toString("base64url")}`
  }
  return {
    env: { ACCESS_ISSUER: issuer, ACCESS_AUD: audience },
    assertion: await issue(),
    issue,
    keys,
    stop: () => server.stop(true),
  }
}
