import { verifySignature } from 'http-message-sig';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  KeyObject,
  verify,
  type JsonWebKey,
} from 'node:crypto';
import Client from '../src';
import { inspect } from 'node:util';
import fixtures from './signed-request-fixtures.json';

jest.mock('../src/internal/utils/sleep', () => ({ sleep: async () => {} }));

const authorizationHeader = 'x-ivy-api-key';
const apiKey = 'synthetic-test-key';
const authorization = apiKey;

const signatureAlgorithms: Record<string, string> = {
  Ed25519: 'ed25519',
  'P-256': 'ecdsa-p256-sha256',
  'ML-DSA-87': 'ml-dsa-87',
};

async function keyPair(algorithm: string): Promise<{ privateKey: KeyObject; publicKey: KeyObject }> {
  if (algorithm === 'Ed25519') return generateKeyPairSync('ed25519');
  if (algorithm === 'P-256') return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error(`${algorithm} did not generate a key pair.`);
  return { privateKey: KeyObject.from(pair.privateKey), publicKey: KeyObject.from(pair.publicKey) };
}

function thumbprintMembers(jwk: JsonWebKey) {
  if (jwk.kty === 'AKP') return { alg: jwk['alg'], kty: jwk.kty, pub: jwk['pub'] };
  if (jwk.kty === 'OKP') return { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

function keyId(publicKey: KeyObject): string {
  const members = thumbprintMembers(publicKey.export({ format: 'jwk' }));
  return createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

function verifyBytes(publicKey: KeyObject, bytes: Uint8Array, signature: Uint8Array): boolean {
  const digest = publicKey.asymmetricKeyType === 'ec' ? 'sha256' : null;
  return verify(digest, bytes, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
}

function privatePem(key: KeyObject): string {
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}

async function verifyRequest(request: Request, publicKey: KeyObject, algorithm: string): Promise<void> {
  const input = request.headers.get('signature-input');
  const signature = request.headers.get('signature');
  const parameters = input?.slice('sig1='.length);
  if (!parameters || !signature) throw new Error('Request signature headers are missing.');
  const body = Buffer.from(await request.clone().arrayBuffer());
  expect(request.headers.get('content-digest')).toBe(
    `sha-256=:${createHash('sha256').update(body).digest('base64')}:`,
  );
  expect(request.headers.get(authorizationHeader)).toBe(authorization);
  expect(parameters).toContain(';created=1800000000;');
  expect(parameters).toMatch(/;nonce="[A-Za-z0-9_-]{32}";/);
  expect(parameters).toContain(';tag="api-request"');
  expect(parameters).toContain(`;keyid="${keyId(publicKey)}";`);
  const signatureAlgorithm = signatureAlgorithms[algorithm];
  if (!signatureAlgorithm) throw new Error(`No signature algorithm for ${algorithm}.`);
  const requiredComponents = ['@method', '@target-uri', authorizationHeader, 'content-digest'];
  for (const name of ['content-type', 'idempotency-key', 'api-version']) {
    if (request.headers.has(name)) requiredComponents.push(name);
  }
  await verifySignature(
    {
      kind: 'request',
      method: request.method,
      targetUri: request.url,
      fields: Array.from(request.headers, ([name, value]) => ({ name, value })),
    },
    {
      label: 'sig1',
      policy: {
        algorithms: [signatureAlgorithm],
        requiredComponents,
        requiredParameters: ['created', 'nonce', 'keyid', 'tag'],
        clockSkew: 60,
        now: Date.now() / 1000,
      },
      resolveVerifier: () => ({
        algorithm: signatureAlgorithm,
        verify: (bytes, signature) => verifyBytes(publicKey, bytes, signature),
      }),
    },
  );
}

describe('marble signed-request fixtures', () => {
  it.each(fixtures)('verifies the $algorithm fixture with its keyid and signature base', async (fixture) => {
    const publicKey = createPublicKey({ key: fixture.requestSigning.publicKey, format: 'jwk' });
    expect(keyId(publicKey)).toBe(fixture.requestSigning.keyId);
    expect(Object.values(signatureAlgorithms)).toContain(fixture.algorithm);
    await verifySignature(
      { ...fixture.request, kind: 'request' },
      {
        label: 'sig1',
        policy: {
          algorithms: [fixture.algorithm],
          requiredComponents: ['@method', '@target-uri', 'authorization', 'content-digest'],
          requiredParameters: ['created', 'nonce', 'keyid', 'tag'],
          clockSkew: 60,
          now: fixture.created,
        },
        resolveVerifier: () => ({
          algorithm: fixture.algorithm,
          verify: (bytes, signature) => {
            expect(Buffer.from(bytes).toString()).toBe(fixture.signatureBase);
            return verifyBytes(publicKey, bytes, signature);
          },
        }),
      },
    );
  });
});

afterEach(() => jest.restoreAllMocks());

describe.each(['Ed25519', 'P-256', 'ML-DSA-87'])('automatic request signing: %s', (algorithm) => {
  it.each(['GET', 'POST'])(
    'signs final %s requests with the registered public-key thumbprint',
    async (method) => {
      jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      const pair = await keyPair(algorithm);
      const requests: Request[] = [];
      const client = new Client({
        apiKey,
        baseURL: 'http://localhost:3333',
        signingPrivateKey: privatePem(pair.privateKey),
        fetch: async (url, init) => {
          requests.push(new Request(url, init));
          expect(init?.redirect).toBe('error');
          return Response.json({ ok: true });
        },
      });
      const options = {
        headers: { 'Api-Version': '2026-05-01' },
        idempotencyKey: 'synthetic-idempotency-key',
      };
      const result =
        method === 'GET' ?
          await client.get('/signing-test?q=%C3%A4&limit=1', options)
        : await client.post('/signing-test?q=%C3%A4&limit=1', {
            ...options,
            body: { message: 'synthetic café' },
          });
      expect(result).toEqual({ ok: true });
      const request = requests[0];
      if (!request) throw new Error('Request was not sent.');
      expect(request.url).toBe('http://localhost:3333/signing-test?q=%C3%A4&limit=1');
      await verifyRequest(request, pair.publicKey, algorithm);
      expect(request.headers.get('signature-input')).toContain('"api-version"');
      if (method === 'POST') {
        expect(request.headers.get('idempotency-key')).toBe('synthetic-idempotency-key');
        expect(request.headers.get('signature-input')).toContain('"idempotency-key"');
        expect(await request.text()).toBe(JSON.stringify({ message: 'synthetic café' }));
      }
      if (method === 'GET') {
        expect(request.headers.get('signature-input')).not.toContain('"content-type"');
        expect(request.headers.get('signature-input')).not.toContain('"idempotency-key"');
      }
    },
  );

  it('replaces pre-existing signature headers with a fresh valid signature', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const pair = await keyPair(algorithm);
    const client = new Client({
      apiKey,
      signingPrivateKey: privatePem(pair.privateKey),
      defaultHeaders: { signature: 'invalid-old-signature', 'signature-input': 'invalid-old-input' },
      fetch: async (url, init) => {
        const request = new Request(url, init);
        await verifyRequest(request, pair.publicKey, algorithm);
        expect(request.headers.get('signature')).not.toContain('invalid-old-signature');
        expect(request.headers.get('signature-input')).not.toContain('invalid-old-input');
        return Response.json({ ok: true });
      },
    });
    await expect(client.get('/signing-test')).resolves.toEqual({ ok: true });
  });

  it('re-signs retries with unique nonces and preserves the idempotency key', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const pair = await keyPair(algorithm);
    const requests: Request[] = [];
    const client = new Client({
      apiKey,
      baseURL: 'http://localhost:3333',
      signingPrivateKey: privatePem(pair.privateKey),
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        return requests.length === 1 ?
            Response.json({ error: 'synthetic retry' }, { status: 500, headers: { 'retry-after-ms': '1' } })
          : Response.json({ ok: true });
      },
    });
    await client.post('/signing-test', { body: { message: 'synthetic retry' } });
    expect(requests).toHaveLength(2);
    const [first, second] = requests;
    if (!first || !second) throw new Error('Retry was not sent.');
    await verifyRequest(first, pair.publicKey, algorithm);
    await verifyRequest(second, pair.publicKey, algorithm);
    expect(second.headers.get('idempotency-key')).toBe(first.headers.get('idempotency-key'));
    expect(second.headers.get('signature-input')).not.toBe(first.headers.get('signature-input'));
  });
});

describe('request signing configuration', () => {
  it('loads the signing key from IVY_SIGNING_PRIVATE_KEY and honors explicit overrides', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const environmentPair = await keyPair('Ed25519');
    const explicitPair = await keyPair('P-256');
    jest.replaceProperty(process, 'env', {
      ...process.env,
      IVY_SIGNING_PRIVATE_KEY: privatePem(environmentPair.privateKey),
    });
    const publicKeys = [environmentPair.publicKey, explicitPair.publicKey];
    let requests = 0;
    const fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      const publicKey = publicKeys[requests];
      if (publicKey) {
        await verifyRequest(request, publicKey, requests === 0 ? 'Ed25519' : 'P-256');
      }
      if (!publicKey) expect(request.headers.has('signature')).toBe(false);
      requests += 1;
      return Response.json({ ok: true });
    });
    await new Client({ apiKey, fetch }).get('/signing-test');
    await new Client({ apiKey, fetch, signingPrivateKey: privatePem(explicitPair.privateKey) }).get(
      '/signing-test',
    );
    await new Client({ apiKey, fetch, signingPrivateKey: null }).get('/signing-test');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('uses the RFC 9964 thumbprint of an ML-DSA-87 key as the keyid', async () => {
    const seed = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
    const pkcs8 = Buffer.concat([Buffer.from('3034020100300b060960864801650304031304228020', 'hex'), seed]);
    const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString('base64')}\n-----END PRIVATE KEY-----`;
    let signatureInput: string | null = null;
    const client = new Client({
      apiKey,
      signingPrivateKey: pem,
      fetch: async (_url, init) => {
        signatureInput = new Headers(init?.headers).get('signature-input');
        return Response.json({ ok: true });
      },
    });
    await client.get('/signing-test');
    expect(signatureInput).toContain(';keyid="mFRsKlw6dHj1-DtDA2Q37S9_J-6bafDaCshNfEFXF4w";');
  });

  it('explains missing runtime algorithm support without sending a request', async () => {
    const pair = await keyPair('Ed25519');
    jest.spyOn(crypto.subtle, 'importKey').mockRejectedValue(new Error('Synthetic unsupported algorithm'));
    const fetch = jest.fn(async () => Response.json({ ok: true }));
    const client = new Client({ apiKey, fetch, signingPrivateKey: privatePem(pair.privateKey) });
    await expect(client.get('/signing-test')).rejects.toThrow(
      'Check that this runtime supports the key algorithm in Web Crypto.',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves signing in withOptions and allows explicitly disabling it', async () => {
    const pair = await keyPair('Ed25519');
    const signed: boolean[] = [];
    const client = new Client({
      apiKey,
      signingPrivateKey: privatePem(pair.privateKey),
      fetch: async (_url, init) => {
        signed.push(new Headers(init?.headers).has('signature'));
        return Response.json({ ok: true });
      },
    });
    await client.withOptions({ timeout: 1000 }).get('/signing-test');
    await client.withOptions({ signingPrivateKey: null }).get('/signing-test');
    expect(signed).toEqual([true, false]);
    expect(inspect(client, { depth: 3 })).not.toContain('PRIVATE KEY');
  });

  it.each(['Ed25519', 'ML-DSA-87'])(
    'keeps %s private keys and signature material out of debug logs',
    async (algorithm) => {
      const pair = await keyPair(algorithm);
      const pem = privatePem(pair.privateKey);
      const entries: unknown[] = [];
      let signature: string | null = null;
      const log = (...arguments_: unknown[]) => {
        entries.push(arguments_);
      };
      const client = new Client({
        apiKey,
        signingPrivateKey: pem,
        logLevel: 'debug',
        logger: { debug: log, info: log, warn: log, error: log },
        fetch: async (_url, init) => {
          signature = new Headers(init?.headers).get('signature');
          return Response.json({ ok: true });
        },
      });
      await client.get('/signing-test');
      const serialized = JSON.stringify(entries);
      expect(entries.length).toBeGreaterThan(0);
      expect(serialized).not.toContain(pem);
      expect(serialized).not.toContain('PRIVATE KEY');
      expect(serialized).not.toContain(apiKey);
      expect(serialized).not.toContain(';nonce=');
      if (!signature) throw new Error('Request was not signed.');
      expect(serialized).not.toContain(signature);
    },
  );

  it('leaves requests unsigned when no signing key is configured', async () => {
    const fetch = jest.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).has('signature')).toBe(false);
      expect(new Headers(init?.headers).has('content-digest')).toBe(false);
      return Response.json({ ok: true });
    });
    await new Client({ apiKey, fetch }).get('/signing-test');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    'invalid-private-key',
    '-----BEGIN PRIVATE KEY-----\nc3ludGhldGljLWludmFsaWQ=\n-----END PRIVATE KEY-----',
  ])('rejects invalid keys before sending a request without exposing their contents', async (pem) => {
    const fetch = jest.fn(async () => Response.json({ ok: true }));
    const client = new Client({ apiKey, signingPrivateKey: pem, fetch });
    await expect(client.get('/signing-test')).rejects.toThrow(/Request signing requires/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['P-384', async () => generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey],
    ['ML-DSA-65', async () => (await keyPair('ML-DSA-65')).privateKey],
  ])('rejects unsupported %s keys before sending a request', async (_name, privateKey) => {
    const fetch = jest.fn(async () => Response.json({ ok: true }));
    const client = new Client({ apiKey, signingPrivateKey: privatePem(await privateKey()), fetch });
    await expect(client.get('/signing-test')).rejects.toThrow(
      'Request signing requires a valid Ed25519, P-256 or ML-DSA-87 private key.',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['text/plain', 'application/x-www-form-urlencoded'])(
    'rejects unsupported content type %s before sending a request',
    async (contentType) => {
      const pair = await keyPair('Ed25519');
      const fetch = jest.fn(async () => Response.json({ ok: true }));
      const client = new Client({ apiKey, signingPrivateKey: privatePem(pair.privateKey), fetch });
      await expect(
        client.post('/signing-test', { body: 'synthetic', headers: { 'content-type': contentType } }),
      ).rejects.toThrow('Request signing requires application/json');
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
