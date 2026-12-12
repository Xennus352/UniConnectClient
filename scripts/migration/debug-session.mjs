import { SignJWT, jwtVerify } from 'jose';

const secret = new TextEncoder().encode('e2e-clone-test-secret');

async function main() {
  // Check env
  console.log('SESSION_SECRET from env:', process.env.SESSION_SECRET ? 'SET' : 'NOT SET');

  // Sign a token
  const token = await new SignJWT({ userId: 'test', email: 'test@test.com', name: 'Test', role: 'admin' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(secret);
  console.log('Token signed successfully');

  // Verify with same secret
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    console.log('Direct verify succeeded:', payload.email);
  } catch (err) {
    console.log('Direct verify failed:', err.message);
  }

  // Verify using secretKey() from session.ts
  const { secretKey } = await import('../../lib/session.ts');
  const key2 = secretKey();
  console.log('Keys equal:', secret.equals(key2));
  try {
    const { payload } = await jwtVerify(token, key2, { algorithms: ['HS256'] });
    console.log('Verify with secretKey succeeded:', payload.email);
  } catch (err) {
    console.log('Verify with secretKey failed:', err.message);
  }
}

main().catch(err => { console.error('FATAL:', err.message); process.exit(1); });
