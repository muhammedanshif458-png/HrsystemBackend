const mongoose = require('mongoose');
const http = require('http');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { app } = require('../server');
const User = require('../models/User');
const Employee = require('../models/Employee');
const hrService = require('../services/hrService');

const TEST_DB_URI = process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017/hr_management_name_test';

let server;
let baseUrl;
let hrToken;

function assert(condition, message) {
  if (!condition) {
    console.error(`  [FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  console.log(`  [PASS] ${message}`);
}

async function request(endpoint, options = {}) {
  const url = `${baseUrl}${endpoint}`;
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  const response = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const status = response.status;
  let json = null;
  try {
    json = await response.json();
  } catch (_) {}

  return { status, body: json };
}

async function run() {
  console.log('\n================================================================');
  console.log('   EMPLOYEE NAME HANDLING & DEDUPLICATION VERIFICATION');
  console.log('================================================================\n');

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  await mongoose.connect(TEST_DB_URI);
  console.log(`Connected to test DB: ${TEST_DB_URI}`);
  await mongoose.connection.db.dropDatabase();

  server = http.createServer(app);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
      console.log(`Test HTTP server listening at ${baseUrl}\n`);
      resolve();
    });
  });

  // 1. Seed HR user
  const hrUser = new User({
    firstName: 'HR',
    lastName: 'Admin',
    email: 'hr.admin@testcorp.com',
    password: 'Password123!',
    role: 'HR',
    isActive: true
  });
  await hrUser.save();

  const hrLogin = await request('/api/auth/login', {
    method: 'POST',
    body: { email: 'hr.admin@testcorp.com', password: 'Password123!' }
  });
  assert(hrLogin.status === 200, 'HR login successful');
  hrToken = hrLogin.body.data.token || hrLogin.body.data.accessToken;

  // ── TEST 1: Create employee with single name "abuk" ─────────────────────────
  console.log('\n--- TEST 1: Create Single-Name Employee "abuk" ---');
  {
    const res = await request('/api/hr/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${hrToken}` },
      body: {
        employeeId: 'EMP-ABUK-01',
        name: 'abuk',
        email: 'abuk@testcorp.com',
        phone: '9876543201',
        department: 'Tech',
        designation: 'Software Engineer',
        password: 'Password123!',
      }
    });

    assert(res.status === 201, 'POST /employees with single name "abuk" returned 201');
    assert(res.body.data.firstName === 'abuk', 'Persisted firstName is "abuk"');
    assert(res.body.data.lastName === '', 'Persisted lastName is empty string ""');
    assert(res.body.data.name === 'abuk', 'Virtual name is "abuk" (not "abuk abuk")');

    // Verify in database document
    const empDoc = await Employee.findOne({ employeeId: 'EMP-ABUK-01' });
    assert(empDoc.firstName === 'abuk', 'DB firstName is "abuk"');
    assert(empDoc.lastName === '', 'DB lastName is ""');
    assert(empDoc.name === 'abuk', 'DB virtual name is "abuk"');
  }

  // ── TEST 2: Create employee with two-part name "Abu K" ─────────────────────
  console.log('\n--- TEST 2: Create Two-Part Name Employee "Abu K" ---');
  {
    const res = await request('/api/hr/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${hrToken}` },
      body: {
        employeeId: 'EMP-ABUK-02',
        name: 'Abu K',
        email: 'abu.k@testcorp.com',
        phone: '9876543202',
        department: 'Design',
        designation: 'UI Designer',
        password: 'Password123!',
      }
    });

    assert(res.status === 201, 'POST /employees with two-part name "Abu K" returned 201');
    assert(res.body.data.firstName === 'Abu', 'Persisted firstName is "Abu"');
    assert(res.body.data.lastName === 'K', 'Persisted lastName is "K"');
    assert(res.body.data.name === 'Abu K', 'Virtual name is "Abu K"');
  }

  // ── TEST 3: Legacy Record with duplicate firstName and lastName ────────────
  console.log('\n--- TEST 3: Legacy Record with Identical firstName and lastName ---');
  {
    // Simulate an existing record in MongoDB created prior to the fix
    const legacyUser = new User({
      firstName: 'legacyabuk',
      lastName: 'legacyabuk',
      email: 'legacy@testcorp.com',
      password: 'Password123!',
      role: 'STAFF',
      isActive: true
    });
    await legacyUser.save();

    const legacyEmp = new Employee({
      employeeId: 'EMP-LEGACY-01',
      user: legacyUser._id,
      firstName: 'legacyabuk',
      lastName: 'legacyabuk',
      email: 'legacy@testcorp.com',
      phone: '9876543203',
      department: 'Tech',
      designation: 'QA Tester',
      status: 'ACTIVE'
    });
    await legacyEmp.save();

    // Verify virtual getter
    assert(legacyEmp.name === 'legacyabuk', 'Virtual getter resolves legacy duplicate to single name "legacyabuk"');

    // Verify GET /api/hr/employees
    const listRes = await request('/api/hr/employees', {
      headers: { Authorization: `Bearer ${hrToken}` }
    });
    assert(listRes.status === 200, 'GET /api/hr/employees returned 200');
    const employees = listRes.body.data;

    const singleNameEmp = employees.find(e => e.employeeId === 'EMP-ABUK-01');
    assert(singleNameEmp.name === 'abuk', 'GET /api/hr/employees returns "abuk" for single-name employee');

    const twoPartEmp = employees.find(e => e.employeeId === 'EMP-ABUK-02');
    assert(twoPartEmp.name === 'Abu K', 'GET /api/hr/employees returns "Abu K" for two-part employee');

    const legacyFound = employees.find(e => e.employeeId === 'EMP-LEGACY-01');
    assert(legacyFound.name === 'legacyabuk', 'GET /api/hr/employees resolves legacy duplicate to "legacyabuk"');
  }

  console.log('\n================================================================');
  console.log('   ALL EMPLOYEE NAME TESTS PASSED SUCCESSFULLY!');
  console.log('================================================================\n');

  await mongoose.disconnect();
  server.close();
  process.exit(0);
}

run().catch((err) => {
  console.error('\n[FATAL ERROR]', err);
  if (server) server.close();
  process.exit(1);
});
