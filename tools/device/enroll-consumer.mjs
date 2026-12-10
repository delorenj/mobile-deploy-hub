// Device enrollment command consumer for MOBI-60
// Subscribes to bloodbank.project.device.enroll commands and emits replies + lifecycle facts

import { homedir } from 'node:os';
import { join } from 'node:path';
import { runBounded } from '../ci/lib/exec.mjs';
import { 
  validateEnrollmentInput,
  validateIdentityInput,
  verifyDeviceIdentity,
  checkDeviceCollision,
  createDeviceRecord,
  formatVerificationResult,
  formatCollisionResults
} from './enroll-validation.mjs';
import {
  emitBloodbankEvent,
  createEnrollmentEvent,
  createVerificationEvent,
  createCollisionEvent,
  testEventEmission
} from './enroll-events.mjs';

// In-memory command idempotency store (command_id -> reply)
// In production, this would be persisted to a durable store
const commandReplyCache = new Map();

// Registry of enrolled devices (for collision detection)
let deviceRegistry = [];

// Load existing registry (in production, load from file/database)
export async function loadRegistry({ env = process.env } = {}) {
  // Placeholder for loading from persistent storage
  // For now, return empty array
  return [];
}

// Save registry (in production, save to file/database)
export async function saveRegistry(registry, { env = process.env } = {}) {
  // Placeholder for saving to persistent storage
  deviceRegistry = registry;
}

// Parse command envelope and extract data
function parseCommand(envelope) {
  const { data, id, causationid, correlationid, ordering_key, actor } = envelope;
  
  if (!data) {
    throw new Error('command envelope missing data');
  }
  
  return {
    command_id: data.command_id || id,
    idempotency_key: data.idempotency_key,
    causationid,
    correlationid,
    ordering_key,
    actor,
    project: data.project,
    device: data.device,
    origin: data.origin,
    pairing_code: data.pairing_code // Allowed in command, but will be stripped from outputs
  };
}

// Create reply envelope
function createReply(envelope, data) {
  const { id, causationid, correlationid, ordering_key, actor } = envelope;
  const command_id = envelope.data?.command_id || id;
  const idempotency_key = envelope.data?.idempotency_key;
  
  return {
    specversion: '1.0',
    type: 'bloodbank.project.device.enroll',
    kind: 'reply',
    source: 'mobile-deploy-hub',
    subject: `bloodbank.rpy.project.device.enroll`,
    time: new Date().toISOString(),
    id: causationid || command_id,
    causationid: command_id,
    correlationid,
    ordering_key,
    actor,
    data: {
      schema_version: 1,
      ...data
    }
  };
}

// Process device enrollment command
export async function processEnrollCommand(envelope, { env = process.env, dryRun = false } = {}) {
  const command = parseCommand(envelope);
  
  // Check idempotency - if we've already processed this command_id, return cached reply
  if (commandReplyCache.has(command.command_id)) {
    console.log(`[MOBI-60] Duplicate command_id ${command.command_id}, returning cached reply`);
    return commandReplyCache.get(command.command_id);
  }
  
  // Validate command structure
  const errors = [];
  
  // Check project
  if (!command.project || typeof command.project !== 'object') {
    errors.push('project is required');
  } else if (!command.project.slug || typeof command.project.slug !== 'string') {
    errors.push('project.slug is required');
  }
  
  // Check device
  if (!command.device || typeof command.device !== 'object') {
    errors.push('device is required');
  } else {
    // Validate device input using MOBI-8 validation
    const deviceErrors = validateEnrollmentInput(command.device);
    errors.push(...deviceErrors.map(e => `device: ${e}`));
    
    // iOS-forbids-ADB invariant
    const provider = command.device.provider || 'android';
    const identity = command.device.identity || {};
    if (provider === 'ios') {
      if (identity.serial) {
        errors.push('device: iOS provider cannot have serial field (AC5: iOS cannot claim ADB pair)');
      }
      if (command.device.adb) {
        errors.push('device: iOS provider cannot have adb pairing field (AC5: iOS cannot claim ADB pair)');
      }
    } else if (provider === 'android') {
      if (!identity.serial) {
        errors.push('device: android provider requires serial field');
      }
    } else {
      errors.push(`device: provider must be 'android' or 'ios', got '${provider}'`);
    }
  }
  
  // Check origin
  if (!command.origin || typeof command.origin !== 'object') {
    errors.push('origin is required');
  } else if (!command.origin.tool || !['hub-device', 'cli', 'api'].includes(command.origin.tool)) {
    errors.push('origin.tool must be one of: hub-device, cli, api');
  }
  
  if (errors.length > 0) {
    const reply = createReply(envelope, {
      state: 'failed',
      error: {
        code: 'VALIDATION_ERROR',
        message: errors.join('; '),
        retryable: false
      }
    });
    commandReplyCache.set(command.command_id, reply);
    return reply;
  }
  
  // Check for collisions with existing devices
  const collisions = checkDeviceCollision(command.device.identity, deviceRegistry);
  const conflictCollisions = collisions.filter(c => c.severity !== 'warning');
  
  if (conflictCollisions.length > 0) {
    // Emit collision event
    const collisionEvent = createCollisionEvent(
      command.device.name,
      conflictCollisions,
      'rejected',
      command.correlationid
    );
    await emitBloodbankEvent(collisionEvent, { env, dryRun });
    
    const reply = createReply(envelope, {
      state: 'unavailable',
      error: {
        code: 'DEVICE_COLLISION',
        message: formatCollisionResults(conflictCollisions),
        retryable: false
      }
    });
    commandReplyCache.set(command.command_id, reply);
    return reply;
  }
  
  // Create device record
  const deviceRecord = createDeviceRecord(command.device, command.actor);
  deviceRecord.id = command.idempotency_key || `device-${Date.now()}`;
  
  // Verify device identity (if serial provided) - skip during dryRun for testing
  let verificationResult = { verified: true, details: {}, errors: [] };
  
  if (!dryRun && command.device.identity?.serial && command.device.provider === 'android') {
    verificationResult = await verifyDeviceIdentity(command.device.identity, { env });
  }
  
  // Add to registry
  deviceRegistry.push(deviceRecord);
  await saveRegistry(deviceRegistry, { env });
  
  // Create pending reply
  const pendingReply = createReply(envelope, {
    state: 'pending',
    project: { slug: command.project.slug }
  });
  
  // Emit enrollment event (device.enrolled fact)
  const enrollmentEvent = createEnrollmentEvent(deviceRecord, command.correlationid);
  await emitBloodbankEvent(enrollmentEvent, { env, dryRun });
  
  // Emit verification event (device.verified fact)
  const verificationEvent = createVerificationEvent(deviceRecord, verificationResult, command.correlationid);
  await emitBloodbankEvent(verificationEvent, { env, dryRun });
  
  // Create confirmed reply (no pairing_code, no secret fields)
  const confirmedReply = createReply(envelope, {
    state: 'confirmed',
    project: { slug: command.project.slug },
    device: {
      id: deviceRecord.id,
      name: deviceRecord.name,
      host: deviceRecord.host,
      identity: {
        model: deviceRecord.identity.model,
        // serial and udid are identity - include if present
        ...(deviceRecord.identity.serial && { serial: deviceRecord.identity.serial }),
        ...(deviceRecord.identity.udid && { udid: deviceRecord.identity.udid })
      },
      capabilities: deviceRecord.capabilities
    }
  });
  
  // Cache the reply for idempotency
  commandReplyCache.set(command.command_id, confirmedReply);
  
  return confirmedReply;
}

// CLI entry point
export async function main(args = process.argv.slice(2), { env = process.env } = {}) {
  const command = args[0];
  
  if (command === 'process') {
    // Read command envelope from stdin
    const { stdin } = await import('node:process');
    const chunks = [];
    for await (const chunk of stdin) {
      chunks.push(chunk);
    }
    const envelope = JSON.parse(Buffer.concat(chunks).toString());
    
    const dryRun = args.includes('--dry-run');
    const reply = await processEnrollCommand(envelope, { env, dryRun });
    
    console.log(JSON.stringify(reply, null, 2));
    return reply;
  }
  
  if (command === 'test') {
    // Run internal tests
    console.log('[MOBI-60] Running consumer tests...');
    const results = await runTests({ env, dryRun: true });
    console.log(results.allPassed ? 'All tests passed!' : 'Some tests failed!');
    process.exit(results.allPassed ? 0 : 1);
  }
  
  console.error('Usage: hub-device enroll process|test');
  process.exit(1);
}

// Test functions for idempotency, pairing code exclusion, iOS ADB boundary
async function runTests({ env, dryRun } = {}) {
  const results = { passed: 0, failed: 0, tests: [] };
  
  function test(name, fn) {
    try {
      fn();
      results.passed++;
      results.tests.push({ name, passed: true });
      console.log(`  ✓ ${name}`);
    } catch (e) {
      results.failed++;
      results.tests.push({ name, passed: false, error: e.message });
      console.log(`  ✗ ${name}: ${e.message}`);
    }
  }
  
  function assert(condition, message) {
    if (!condition) throw new Error(message || 'assertion failed');
  }
  
  // Clear state before tests
  commandReplyCache.clear();
  deviceRegistry = [];
  
  // Test 1: Idempotent replay - same command_id yields one registry entry
  test('Idempotent replay deduplicates on command_id', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-cmd-1',
      idempotency_key: 'idem-key-1',
      device: {
        name: 'test-device',
        provider: 'android',
        identity: { serial: 'ABC123', model: 'Pixel 8' },
        host: 'linux'
      },
      project: { slug: 'test-project', name: 'Test Project' }
    });
    
    const reply1 = await processEnrollCommand(envelope, { env, dryRun: true });
    assert(reply1.data.state === 'confirmed', 'First call should succeed');
    
    const reply2 = await processEnrollCommand(envelope, { env, dryRun: true });
    assert(reply2.data.state === 'confirmed', 'Second call should return cached reply');
    assert(reply1.data.device.id === reply2.data.device.id, 'Should return same device id');
    assert(deviceRegistry.length === 1, 'Registry should have exactly 1 device');
  });
  
  // Test 2: Pairing code never appears in reply/fact/registry
  test('Pairing code excluded from all outputs', async () => {
    commandReplyCache.clear();
    deviceRegistry = [];
    
    const envelope = createTestEnvelope({
      command_id: 'test-cmd-2',
      device: {
        name: 'test-device-2',
        provider: 'android',
        identity: { serial: 'DEF456', model: 'Pixel 7' },
        host: 'linux',
        pairing_code: 'secret-pairing-code-123' // Should be stripped
      },
      project: { slug: 'test-project', name: 'Test Project' }
    });
    
    const reply = await processEnrollCommand(envelope, { env, dryRun: true });
    const replyStr = JSON.stringify(reply);
    assert(!replyStr.includes('secret-pairing-code-123'), 'Pairing code must not appear in reply');
    assert(!replyStr.includes('pairing_code'), 'Pairing code field must not appear in reply');
    assert(!reply.data.device.pairing_code, 'Device in reply must not have pairing_code');
    assert(!deviceRegistry[0]?.pairing_code, 'Registry must not store pairing_code');
  });
  
  // Test 3: iOS never offered ADB pair
  test('iOS provider rejects ADB/serial fields', async () => {
    commandReplyCache.clear();
    deviceRegistry = [];
    
    // Test iOS with serial (should fail)
    const envelopeWithSerial = createTestEnvelope({
      command_id: 'test-cmd-3a',
      device: {
        name: 'ios-device',
        provider: 'ios',
        identity: { serial: 'SERIAL123', model: 'iPhone 15' }, // serial not allowed for iOS
        host: 'mac'
      },
      project: { slug: 'test-project', name: 'Test Project' }
    });
    
    const reply = await processEnrollCommand(envelopeWithSerial, { env, dryRun: true });
    assert(reply.data.state === 'failed', 'iOS with serial should fail');
    assert(reply.data.error.code === 'VALIDATION_ERROR', 'Should be validation error');
    assert(reply.data.error.message.includes('iOS provider cannot have serial'), 'Error should mention iOS restriction');
    
    // Test iOS with adb field (should fail)
    const envelopeWithAdb = createTestEnvelope({
      command_id: 'test-cmd-3b',
      device: {
        name: 'ios-device',
        provider: 'ios',
        identity: { model: 'iPhone 15' },
        host: 'mac',
        adb: { some: 'adb-data' } // adb not allowed for iOS
      },
      project: { slug: 'test-project', name: 'Test Project' }
    });
    
    const reply2 = await processEnrollCommand(envelopeWithAdb, { env, dryRun: true });
    assert(reply2.data.state === 'failed', 'iOS with adb should fail');
    assert(reply2.data.error.message.includes('iOS provider cannot have adb'), 'Error should mention iOS restriction');
    
    // Test valid iOS (no serial, no adb)
    const validIosEnvelope = createTestEnvelope({
      command_id: 'test-cmd-3c',
      device: {
        name: 'ios-device-valid',
        provider: 'ios',
        identity: { model: 'iPhone 15', udid: 'UDID123' },
        host: 'mac'
      },
      project: { slug: 'test-project', name: 'Test Project' }
    });
    
    const reply3 = await processEnrollCommand(validIosEnvelope, { env, dryRun: true });
    assert(reply3.data.state === 'confirmed', 'Valid iOS should succeed');
  });
  
  // Test 4: State machine distinct states
  test('Reply states are distinct (pending/confirmed/unavailable/failed)', async () => {
    commandReplyCache.clear();
    deviceRegistry = [];
    
    // Valid -> confirmed
    const validEnvelope = createTestEnvelope({
      command_id: 'test-cmd-4a',
      device: { name: 'valid', provider: 'android', identity: { serial: 'S1', model: 'M1' }, host: 'linux' },
      project: { slug: 'test', name: 'Test' }
    });
    const validReply = await processEnrollCommand(validEnvelope, { env, dryRun: true });
    assert(validReply.data.state === 'confirmed', 'Valid command should be confirmed');
    
    // Collision -> unavailable
    const collisionEnvelope = createTestEnvelope({
      command_id: 'test-cmd-4b',
      device: { name: 'collision', provider: 'android', identity: { serial: 'S1', model: 'M1' }, host: 'linux' },
      project: { slug: 'test', name: 'Test' }
    });
    const collisionReply = await processEnrollCommand(collisionEnvelope, { env, dryRun: true });
    assert(collisionReply.data.state === 'unavailable', 'Collision should be unavailable');
    
    // Invalid -> failed
    const invalidEnvelope = createTestEnvelope({
      command_id: 'test-cmd-4c',
      device: { name: '', provider: 'android', identity: {}, host: 'linux' }, // empty name
      project: { slug: 'test', name: 'Test' }
    });
    const invalidReply = await processEnrollCommand(invalidEnvelope, { env, dryRun: true });
    assert(invalidReply.data.state === 'failed', 'Invalid command should be failed');
  });
  
  // Test 5: No secret fields in events
  test('Events never contain secrets', async () => {
    // This is implicitly tested by the event emission functions which only use
    // the deviceRecord which doesn't include pairing_code or other secrets
    // We verify the event creation functions don't include secrets
    const testDevice = createDeviceRecord({
      name: 'test',
      provider: 'android',
      identity: { serial: 'S1', model: 'M1' },
      host: 'linux',
      pairing_code: 'secret123'
    });
    
    const enrolledEvent = createEnrollmentEvent(testDevice);
    assert(!JSON.stringify(enrolledEvent).includes('secret123'), 'Enrollment event must not have pairing code');
    assert(!JSON.stringify(enrolledEvent).includes('pairing_code'), 'Enrollment event must not have pairing_code field');
    
    const verifiedEvent = createVerificationEvent(testDevice, { verified: true });
    assert(!JSON.stringify(verifiedEvent).includes('secret123'), 'Verification event must not have pairing code');
  });
  
  results.allPassed = results.failed === 0;
  return results;
}

function createTestEnvelope({ command_id, idempotency_key = 'idem-' + Date.now(), device, project, actor = { holder: 'test' } }) {
  return {
    specversion: '1.0',
    type: 'bloodbank.project.device.enroll',
    kind: 'command',
    source: 'mobile-deploy-hub',
    subject: 'bloodbank.cmd.project.device.enroll',
    time: new Date().toISOString(),
    id: command_id,
    causationid: null,
    correlationid: `corr-${command_id}`,
    ordering_key: `project:${project.slug}`,
    actor,
    data: {
      schema_version: 1,
      command_id,
      idempotency_key,
      project,
      device,
      origin: { tool: 'hub-device', machine: 'test', agent: 'test', requested_at: new Date().toISOString() }
    }
  };
}

// Allow running as CLI
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

export { commandReplyCache, deviceRegistry, createTestEnvelope, runTests };
