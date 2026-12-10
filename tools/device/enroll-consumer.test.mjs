// Tests for MOBI-60 device enrollment consumer

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { 
  processEnrollCommand, 
  commandReplyCache, 
  deviceRegistry,
  createTestEnvelope,
  runTests
} from './enroll-consumer.mjs';

describe('MOBI-60 Device Enrollment Consumer', () => {
  beforeEach(() => {
    commandReplyCache.clear();
    deviceRegistry.length = 0; // Clear array in place
  });
  
  it('should process valid android enrollment', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-android-1',
      device: {
        name: 'pixel-8',
        provider: 'android',
        identity: { serial: 'ABC123', model: 'Pixel 8' },
        host: 'linux'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply = await processEnrollCommand(envelope, { dryRun: true });
    
    assert.strictEqual(reply.kind, 'reply');
    assert.strictEqual(reply.type, 'bloodbank.project.device.enroll');
    assert.strictEqual(reply.data.state, 'confirmed');
    assert.strictEqual(reply.data.device.identity.serial, 'ABC123');
    assert.strictEqual(reply.causationid, 'test-android-1');
    assert(deviceRegistry.length === 1);
  });
  
  it('should process valid ios enrollment', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-ios-1',
      device: {
        name: 'iphone-15',
        provider: 'ios',
        identity: { model: 'iPhone 15', udid: 'UDID123' },
        host: 'mac'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply = await processEnrollCommand(envelope, { dryRun: true });
    
    assert.strictEqual(reply.data.state, 'confirmed');
    assert.strictEqual(reply.data.device.identity.model, 'iPhone 15');
    assert.strictEqual(reply.data.device.identity.udid, 'UDID123');
    assert(!reply.data.device.identity.serial);
  });
  
  it('should reject ios with serial field', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-ios-serial',
      device: {
        name: 'iphone-15',
        provider: 'ios',
        identity: { serial: 'ABC123', model: 'iPhone 15' },
        host: 'mac'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply = await processEnrollCommand(envelope, { dryRun: true });
    
    assert.strictEqual(reply.data.state, 'failed');
    assert.strictEqual(reply.data.error.code, 'VALIDATION_ERROR');
    assert(reply.data.error.message.includes('iOS provider cannot have serial'));
  });
  
  it('should reject ios with adb field', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-ios-adb',
      device: {
        name: 'iphone-15',
        provider: 'ios',
        identity: { model: 'iPhone 15' },
        host: 'mac',
        adb: { some: 'adb-data' }
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply = await processEnrollCommand(envelope, { dryRun: true });
    
    assert.strictEqual(reply.data.state, 'failed');
    assert(reply.data.error.message.includes('iOS provider cannot have adb'));
  });
  
  it('should reject android without serial', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-android-no-serial',
      device: {
        name: 'pixel-8',
        provider: 'android',
        identity: { model: 'Pixel 8' },
        host: 'linux'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply = await processEnrollCommand(envelope, { dryRun: true });
    
    assert.strictEqual(reply.data.state, 'failed');
    assert(reply.data.error.message.includes('android provider requires serial'));
  });
  
  it('should deduplicate on command_id', async () => {
    const envelope = createTestEnvelope({
      command_id: 'dedupe-test',
      device: {
        name: 'pixel-8',
        provider: 'android',
        identity: { serial: 'ABC123', model: 'Pixel 8' },
        host: 'linux'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply1 = await processEnrollCommand(envelope, { dryRun: true });
    const reply2 = await processEnrollCommand(envelope, { dryRun: true });
    
    assert.strictEqual(reply1.data.device.id, reply2.data.device.id);
    assert.strictEqual(deviceRegistry.length, 1);
  });
  
  it('should exclude pairing_code from all outputs', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-pairing-code',
      device: {
        name: 'pixel-8',
        provider: 'android',
        identity: { serial: 'ABC123', model: 'Pixel 8' },
        host: 'linux',
        pairing_code: 'secret-pairing-123'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply = await processEnrollCommand(envelope, { dryRun: true });
    const replyStr = JSON.stringify(reply);
    
    assert(!replyStr.includes('secret-pairing-123'));
    assert(!replyStr.includes('pairing_code'));
    assert(!reply.data.device.pairing_code);
    assert(!deviceRegistry[0]?.pairing_code);
  });
  
  it('should detect device collision and return unavailable', async () => {
    const device = {
      name: 'pixel-8',
      provider: 'android',
      identity: { serial: 'SAMESERIAL', model: 'Pixel 8' },
      host: 'linux'
    };
    
    const envelope1 = createTestEnvelope({
      command_id: 'collision-1',
      device,
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply1 = await processEnrollCommand(envelope1, { dryRun: true });
    assert.strictEqual(reply1.data.state, 'confirmed');
    
    const envelope2 = createTestEnvelope({
      command_id: 'collision-2',
      device,
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply2 = await processEnrollCommand(envelope2, { dryRun: true });
    assert.strictEqual(reply2.data.state, 'unavailable');
    assert.strictEqual(reply2.data.error.code, 'DEVICE_COLLISION');
  });
  
  it('should return cached reply for duplicate command_id', async () => {
    const envelope = createTestEnvelope({
      command_id: 'cached-test',
      device: {
        name: 'pixel-8',
        provider: 'android',
        identity: { serial: 'ABC123', model: 'Pixel 8' },
        host: 'linux'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    await processEnrollCommand(envelope, { dryRun: true });
    const cached = commandReplyCache.get('cached-test');
    assert(cached);
    assert.strictEqual(cached.data.state, 'confirmed');
  });
  
  it('should verify valid ios without adb pair', async () => {
    const envelope = createTestEnvelope({
      command_id: 'test-ios-valid',
      device: {
        name: 'iphone-15',
        provider: 'ios',
        identity: { model: 'iPhone 15', udid: 'UDID123' },
        host: 'mac'
      },
      project: { slug: 'my-app', name: 'My App' }
    });
    
    const reply = await processEnrollCommand(envelope, { dryRun: true });
    
    assert.strictEqual(reply.data.state, 'confirmed');
    assert.strictEqual(reply.data.device.identity.model, 'iPhone 15');
    assert.strictEqual(reply.data.device.identity.udid, 'UDID123');
    // No adb pairing capability for iOS
    assert(!reply.data.device.capabilities?.adb_pairing);
  });
});
