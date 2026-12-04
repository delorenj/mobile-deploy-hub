// Tests for MOBI-8 device enrollment functionality
// Tests the enroll command with validation, lifecycle events, and security constraints

import test from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Mock environment for testing
const mockEnv = {
  ...process.env,
  HUB_DEVICE_HOME: '/tmp/test-hub-device',
  HUB_ADB: '/tmp/mock-adb',
  USER: 'test-user'
};

// Mock ADB responses for device verification
const mockAdbOutput = `
[ro.product.model]: [SM-S948U]
[ro.product.manufacturer]: [Samsung]
[ro.serialno]: [R5GL43A7PCH]
`;

// Mock bb-emit for Bloodbank events
const mockBloodbankEvents = [];

function createMockRegistry() {
  const registryDir = '/tmp/test-registry';
  if (!existsSync(registryDir)) {
    mkdirSync(registryDir, { recursive: true });
  }
  const registryFile = join(registryDir, 'registry.json');
  const emptyRegistry = {
    resources: [],
    pools: []
  };
  writeFileSync(registryFile, JSON.stringify(emptyRegistry, null, 2));
  return registryFile;
}

function createMockAdbScript() {
  const adbScript = '/tmp/mock-adb';
  const scriptContent = `#!/bin/bash
if [ "$1" = "shell" ] && [ "$2" = "getprop" ]; then
  echo '${mockAdbOutput}'
else
  echo "ADB command not mocked: $@"
  exit 1
fi`;
  writeFileSync(adbScript, scriptContent);
  chmodSync(adbScript, '755');
  return adbScript;
}

test('MOBI-8: Device enrollment command validation', async () => {
  // Test missing required parameters
  const { stdout, stderr } = await runCommand(['enroll']);
  assert(stderr.includes('enroll requires --name <device_name>'));

  // Test invalid device name (security constraint)
  const { stderr: stderr2 } = await runCommand(['enroll', '--name', 'test;rm -rf /']);
  assert(stderr2.includes('device name contains invalid characters'));

  // Test missing identity information
  const { stderr: stderr3 } = await runCommand(['enroll', '--name', 'test-device']);
  assert(stderr3.includes('enroll requires at least one of --model, --serial, or --udid'));
});

test('MOBI-8: Device identity verification', async () => {
  createMockAdbScript();
  
  // Test successful device verification
  const { stdout, stderr } = await runCommand([
    'enroll', 
    '--name', 'test-device',
    '--serial', 'R5GL43A7PCH',
    '--model', 'SM-S948U',
    '--verify'
  ]);
  assert(stdout.includes('HUB_DEVICE_VERIFIED'));
  assert(stderr.includes('HUB_DEVICE_VERIFIED R5GL43A7PCH'));
  
  // Test model mismatch
  const { stderr: stderr2 } = await runCommand([
    'enroll',
    '--name', 'test-device2', 
    '--serial', 'R5GL43A7PCH',
    '--model', 'WRONG_MODEL',
    '--verify'
  ]);
  assert(stderr2.includes('model mismatch'));
});

test('MOBI-8: Device collision detection', async () => {
  createMockRegistry();
  
  // Enroll first device
  await runCommand([
    'enroll',
    '--name', 'unique-device',
    '--serial', 'UNIQUE123',
    '--why', 'test enrollment'
  ]);
  
  // Try to enroll duplicate device
  const { stderr } = await runCommand([
    'enroll',
    '--name', 'duplicate-device',
    '--serial', 'UNIQUE123',
    '--why', 'test duplicate'
  ]);
  assert(stderr.includes('device duplicate-device already exists'));
  
  // Test wait flag for existing device
  const { stdout: stdout2 } = await runCommand([
    'enroll',
    '--name', 'duplicate-device',
    '--serial', 'UNIQUE123',
    '--wait'
  ]);
  assert(stdout2.includes('HUB_DEVICE_ALREADY_EXISTS'));
});

test('MOBI-8: Registry persistence', async () => {
  createMockRegistry();
  
  // Enroll device
  await runCommand([
    'enroll',
    '--name', 'persistent-device',
    '--udid', 'UDID123',
    '--host', 'linux',
    '--why', 'test persistence'
  ]);
  
  // Verify registry entry exists
  const registryFile = '/tmp/test-registry/registry.json';
  const registry = JSON.parse(readFileSync(registryFile, 'utf8'));
  const device = registry.resources.find(r => r.name === 'persistent-device');
  
  assert(device, 'Device should be in registry');
  assert(device.identity.udid === 'UDID123');
  assert(device.capabilities.android_wireless === true);
  assert(device.capabilities.usb_pairing === true);
});

test('MOBI-8: Bloodbank lifecycle events', async () => {
  // Mock bb-emit to capture events
  mockBloodbankEvents.length = 0;
  
  await runCommand([
    'enroll',
    '--name', 'event-device',
    '--serial', 'EVENT123',
    '--why', 'test lifecycle events'
  ]);
  
  // Verify Bloodbank event was emitted
  assert(mockBloodbankEvents.length > 0);
  const event = mockBloodbankEvents[0];
  assert(event.type === 'bloodbank.project.device.enrolled');
  assert(event.published.device_name === 'event-device');
  assert(event.published.serial === 'EVENT123');
  assert(event.correlation_id.startsWith('enroll-'));
});

test('MOBI-8: Security constraints', async () => {
  // Test shell command injection prevention
  const { stderr } = await runCommand([
    'enroll',
    '--name', 'test;echo "hacked"',
    '--serial', 'SEC123'
  ]);
  assert(stderr.includes('device name contains invalid characters'));
  
  // Test environment variable protection
  const { stderr: stderr2 } = await runCommand([
    'enroll',
    '--name', 'test-device',
    '--serial', 'SEC123',
    '--holder', '${USER}attacker'
  ]);
  // Should not allow environment variable expansion in holder
  assert(!stderr2.includes('attacker'));
});

test('MOBI-8: Device snapshot verification', async () => {
  createMockRegistry();
  
  // Enroll device with snapshot
  const { stdout, stderr } = await runCommand([
    'enroll',
    '--name', 'snapshot-device',
    '--serial', 'SNAP123',
    '--model', 'Pixel 7',
    '--verify',
    '--json'
  ]);
  
  const result = JSON.parse(stdout);
  assert(result.success === true);
  assert(result.device_id);
  assert(result.device_name === 'snapshot-device');
  assert(result.message === 'Device enrolled successfully');
  assert(result.timestamp);
  
  // Verify no destructive operations
  const registryFile = '/tmp/test-registry/registry.json';
  const registry = JSON.parse(readFileSync(registryFile, 'utf8'));
  const device = registry.resources.find(r => r.name === 'snapshot-device');
  
  assert(device, 'Device should be preserved in registry');
  assert(device.identity.serial === 'SNAP123');
  assert(device.identity.model === 'Pixel 7');
});

test('MOBI-8: Re-enrollment idempotency', async () => {
  createMockRegistry();
  
  // First enrollment
  await runCommand([
    'enroll',
    '--name', 'idempotent-device',
    '--serial', 'IDEMP123',
    '--why', 'first enrollment'
  ]);
  
  // Second enrollment with same serial should not create duplicate
  const { stderr } = await runCommand([
    'enroll',
    '--name', 'idempotent-device2',
    '--serial', 'IDEMP123',
    '--why', 'second enrollment'
  ]);
  assert(stderr.includes('device idempotent-device2 already exists'));
  
  // Verify only one device exists in registry
  const registryFile = '/tmp/test-registry/registry.json';
  const registry = JSON.parse(readFileSync(registryFile, 'utf8'));
  const devices = registry.resources.filter(r => r.identity?.serial === 'IDEMP123');
  assert(devices.length === 1, 'Should have only one device with this serial');
});

test('MOBI-8: Real device testing simulation', async () => {
  // Simulate real device enrollment workflow
  createMockRegistry();
  
  // Step 1: Discover device
  const { stdout: discover } = await runCommand(['discover', '--json']);
  const discovered = JSON.parse(discover);
  assert(Array.isArray(discovered));
  
  // Step 2: Enroll discovered device
  if (discovered.length > 0) {
    const device = discovered[0];
    await runCommand([
      'enroll',
      '--name', `discovered-${device.id}`,
      '--serial', device.id,
      '--model', device.model || 'unknown',
      '--verify'
    ]);
    
    // Step 3: Verify enrollment
    const { stdout: verify } = await runCommand(['status', '--json']);
    const status = JSON.parse(verify);
    assert(status.resources.some(r => r.identity?.serial === device.id));
  }
});

// Helper function to run hub-device commands
async function runCommand(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [
      join(__dirname, 'hub-device.mjs'),
      ...args
    ], {
      env: { ...mockEnv, ...options.env },
      cwd: __dirname,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    
    let stdout = '';
    let stderr = '';
    
    child.stdout.on('data', data => {
      stdout += data.toString();
    });
    
    child.stderr.on('data', data => {
      stderr += data.toString();
    });
    
    child.on('close', (code) => {
      resolve({ 
        stdout: stdout.trim(), 
        stderr: stderr.trim(), 
        exitCode: code 
      });
    });
    
    child.on('error', (error) => {
      reject(error);
    });
  });
}

// Mock bb-emit function
global.bbEmit = async (events, options) => {
  mockBloodbankEvents.push(...events);
  return { success: true };
};

// Mock registry functions
global.readRegistry = (env) => {
  const registryFile = '/tmp/test-registry/registry.json';
  if (existsSync(registryFile)) {
    return JSON.parse(readFileSync(registryFile, 'utf8'));
  }
  return { resources: [], pools: [] };
};

global.updateRegistry = async (params) => {
  const registryFile = '/tmp/test-registry/registry.json';
  const current = readRegistry(params.env);
  
  if (params.change) {
    const changed = params.change(current);
    writeFileSync(registryFile, JSON.stringify(changed, null, 2));
    return { 
      rev: (current.rev || 0) + 1,
      change: changed
    };
  }
  
  return { rev: current.rev || 0 };
};