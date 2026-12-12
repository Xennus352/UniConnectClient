import pg from 'pg';

const { Client } = pg;
const c = new Client({ connectionString: 'postgresql://uniconnect_migration_reader:UniC0nnect0099@ep-empty-leaf-azyy2750-pooler.c-3.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require' });

await c.connect();

// Check admin user
console.log('=== Admin user ===');
const admin = await c.query("SELECT user_id, email, password_hash FROM users WHERE email = 'nyiminyan0099@gmail.com'");
if (admin.rows.length > 0) {
  const a = admin.rows[0];
  console.log(`  user_id=${a.user_id}, email=${a.email}`);
  console.log(`  password_hash=${a.password_hash?.slice(0, 30)}...`);
  console.log(`  hash starts with: ${a.password_hash?.slice(0, 4)}`);
} else {
  console.log('  NOT FOUND');
}

// Check staff user
console.log('\n=== Staff user (dawmya@gmail.com) ===');
const staff = await c.query("SELECT user_id, email, password_hash FROM users WHERE email = 'dawmya@gmail.com'");
if (staff.rows.length > 0) {
  const s = staff.rows[0];
  console.log(`  user_id=${s.user_id}, email=${s.email}`);
  console.log(`  password_hash=${s.password_hash?.slice(0, 30)}...`);
} else {
  console.log('  NOT FOUND');
}

// Check student user
console.log('\n=== Student user (kyawkyaw100@gmail.com) ===');
const student = await c.query("SELECT user_id, email, password_hash FROM users WHERE email = 'kyawkyaw100@gmail.com'");
if (student.rows.length > 0) {
  const s = student.rows[0];
  console.log(`  user_id=${s.user_id}, email=${s.email}`);
  console.log(`  password_hash=${s.password_hash?.slice(0, 30)}...`);
} else {
  console.log('  NOT FOUND');
}

// Try seed passwords
const bcrypt = await import('bcryptjs');
console.log('\n=== Password verification ===');
if (admin.rows.length > 0) {
  const valid = await bcrypt.compare('@dmin123', admin.rows[0].password_hash);
  console.log(`  Admin @dmin123: ${valid}`);
}
if (staff.rows.length > 0) {
  const valid = await bcrypt.compare('ucstgo@2026', staff.rows[0].password_hash);
  console.log(`  Staff ucstgo@2026: ${valid}`);
}
if (student.rows.length > 0) {
  const valid = await bcrypt.compare('ucstgo@2026', student.rows[0].password_hash);
  console.log(`  Student ucstgo@2026: ${valid}`);
}

await c.end();
