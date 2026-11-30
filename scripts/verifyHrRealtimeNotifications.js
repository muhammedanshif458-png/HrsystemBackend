const mongoose = require('mongoose');
const http = require('http');
const path = require('path');
const dotenv = require('dotenv');
const { io: ioClient } = require('socket.io-client');
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { app } = require('../server');
const socketService = require('../services/socketService');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Task = require('../models/Task');
const Leave = require('../models/Leave');
const { generateAccessToken } = require('../utils/jwt');

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/hr_management_realtime_notifs_test';
const PASSWORD = 'TestPassword123!';
let server;
let baseUrl;
let socketUrl;
const sockets = [];

function assert(ok, message) {
  if (!ok) throw new Error(`FAIL: ${message}`);
  console.log(`  [PASS] ${message}`);
}

async function request(pathname, { token, method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let json;
  try { json = await response.json(); } catch (_) { json = {}; }
  return { status: response.status, body: json };
}

function connectSocket(token) {
  const socket = ioClient(socketUrl, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 5000 });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function eventOnce(socket, name, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for event "${name}"`)), timeout);
    socket.once(name, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

async function seedUser(key, role, department = 'Tech') {
  const email = `${key.toLowerCase()}@realtime-test.com`;
  const user = await User.create({ firstName: key, lastName: 'User', email, password: PASSWORD, role, isActive: true });
  let employee = null;
  if (role === 'STAFF') {
    employee = await Employee.create({
      user: user._id,
      firstName: key,
      lastName: 'User',
      email,
      department,
      designation: 'Software Engineer',
      employeeId: `EMP-${key.toUpperCase()}`,
      status: 'ACTIVE',
      joiningDate: new Date('2024-01-01')
    });
  }
  const token = generateAccessToken({ id: user._id, role });
  return { user, employee, token };
}

async function run() {
  console.log('\n================================================================');
  console.log('   HR REAL-TIME NOTIFICATIONS & SOCKET.IO INTEGRATION SUITE     ');
  console.log('================================================================\n');

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  await mongoose.connect(TEST_DB_URI);
  await Promise.all([
    User.deleteMany({}),
    Employee.deleteMany({}),
    Task.deleteMany({}),
    Leave.deleteMany({})
  ]);
  console.log('Cleaned test database collections.\n');

  server = http.createServer(app);
  socketService.initSocket(server);

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
      socketUrl = `http://127.0.0.1:${port}`;
      console.log(`Test HTTP + WebSocket server listening on port ${port}\n`);
      resolve();
    });
  });

  const hr = await seedUser('AdminHR', 'HR', 'HR');
  const staffTech = await seedUser('BobTech', 'STAFF', 'Tech');
  const staffTele = await seedUser('SaraTele', 'STAFF', 'Telecalling');

  console.log('--- TEST 1: HR Auto-joins hr_notifications Room ---');
  const hrSocket = await connectSocket(hr.token);
  assert(hrSocket.connected, 'HR socket connected successfully');
  console.log('  [PASS] HR socket connected and subscribed to hr_notifications');

  console.log('\n--- TEST 2: Staff Cannot Join hr_notifications Room ---');
  const staffSocket = await connectSocket(staffTech.token);
  assert(staffSocket.connected, 'Staff socket connected');
  const staffJoinPromise = new Promise((resolve) => {
    staffSocket.emit('join_hr_notifications', {}, (res) => {
      resolve(res);
    });
  });
  const staffJoinRes = await staffJoinPromise;
  assert(staffJoinRes && staffJoinRes.success === false, 'Staff explicitly blocked from joining hr_notifications');

  console.log('\n--- TEST 3: Real-Time Leave Application Event (leave_applied) ---');
  const leavePromise = eventOnce(hrSocket, 'leave_applied');
  const applyRes = await request('/api/staff/leaves', {
    token: staffTech.token,
    method: 'POST',
    body: {
      leaveType: 'CASUAL',
      startDate: '2026-12-10',
      endDate: '2026-12-11',
      durationType: 'FULL_DAY',
      reason: 'Personal family trip'
    }
  });
  assert(applyRes.status === 201, 'Staff applied for leave successfully (HTTP 201)');
  const leaveEventData = await leavePromise;
  assert(leaveEventData.leaveId === applyRes.body.data.id || leaveEventData.leaveId === applyRes.body.data._id, 'HR socket received leave_applied with correct leaveId');
  assert(leaveEventData.employeeName.includes('BobTech'), 'leave_applied includes correct employee name');
  assert(leaveEventData.leaveType === 'CASUAL', 'leave_applied includes leaveType');

  console.log('\n--- TEST 4: Real-Time Leave Cancellation Event (leave_cancelled) ---');
  const cancelPromise = eventOnce(hrSocket, 'leave_cancelled');
  const leaveIdToCancel = applyRes.body.data.id || applyRes.body.data._id;
  const cancelRes = await request(`/api/staff/leaves/${leaveIdToCancel}`, {
    token: staffTech.token,
    method: 'DELETE'
  });
  assert(cancelRes.status === 200, 'Staff cancelled leave successfully (HTTP 200)');
  const cancelEventData = await cancelPromise;
  assert(cancelEventData.leaveId === leaveIdToCancel, 'HR socket received leave_cancelled with matching leaveId');
  assert(cancelEventData.status === 'cancelled', 'leave_cancelled indicates cancelled status');

  console.log('\n--- TEST 5: Real-Time Task Completion Event (task_completed) ---');
  const testTask = await Task.create({
    employee: staffTech.employee._id,
    title: 'Resolve production issue #82',
    description: 'Fix race condition in batch processor',
    department: 'Tech',
    status: 'in-progress',
    date: new Date('2026-11-28'),
    dueDate: new Date('2026-12-05')
  });

  const taskPromise = eventOnce(hrSocket, 'task_completed');
  const taskRes = await request(`/api/staff/tasks/${testTask._id}/status`, {
    token: staffTech.token,
    method: 'PATCH',
    body: { status: 'done' }
  });
  assert(taskRes.status === 200, 'Staff marked task as done (HTTP 200)');
  const taskEventData = await taskPromise;
  assert(taskEventData.taskId === testTask._id.toString(), 'HR socket received task_completed with correct taskId');
  assert(taskEventData.status === 'done', 'task_completed event has status: done');
  assert(taskEventData.title === 'Resolve production issue #82', 'task_completed event carries task title');

  console.log('\n--- TEST 6: Global Cross-Department Chat Broadcast to HR ---');
  // Sara in Telecalling sends a message
  const hrChatPromise = eventOnce(hrSocket, 'new_message');
  let staffTechGotTeleMessage = false;
  staffSocket.on('new_message', (m) => {
    if (m.departmentKey === 'telecalling') {
      staffTechGotTeleMessage = true;
    }
  });

  const teleMsgRes = await request('/api/staff/chat/messages', {
    token: staffTele.token,
    method: 'POST',
    body: {
      text: 'Lead conversion rate up 15% this week!'
    }
  });
  assert(teleMsgRes.status === 201, 'Telecalling staff posted message successfully (HTTP 201)');
  const hrReceivedChat = await hrChatPromise;
  assert(hrReceivedChat.departmentKey === 'telecalling', 'HR socket received Telecalling message without joining room first');
  assert(hrReceivedChat.text.includes('Lead conversion rate'), 'HR socket received correct message text');

  // Verify staffTech in Tech department was NOT sent the Telecalling message
  await new Promise(r => setTimeout(r, 300));
  assert(!staffTechGotTeleMessage, 'Staff from Tech was NOT leaked Telecalling department message');

  console.log('\n================================================================');
  console.log('   ALL 6 HR REAL-TIME SOCKET VERIFICATIONS PASSED!              ');
  console.log('================================================================\n');

  for (const s of sockets) {
    s.disconnect();
  }
  await mongoose.disconnect();
  server.close();
  process.exit(0);
}

run().catch(async (err) => {
  console.error('\nVerification failed:', err);
  for (const s of sockets) s.disconnect();
  if (server) server.close();
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  process.exit(1);
});
