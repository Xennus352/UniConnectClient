import { signSession } from '../../lib/session.ts';
import { verifySession } from '../../lib/session.ts';

async function main() {
  console.log('SESSION_SECRET:', process.env.SESSION_SECRET ? 'SET' : 'NOT SET');

  // Sign using the module's signSession
  const token = await signSession({
    userId: 'test',
    email: 'test@test.com',
    name: 'Test',
    role: 'admin',
  });
  console.log('Token from signSession:', token.slice(0, 40) + '...');

  // Verify using the module's verifySession
  const claims = await verifySession(token);
  console.log('verifySession result:', claims ? claims.email : 'NULL');
}

main().catch(err => { console.error('FATAL:', err.message); process.exit(1); });
