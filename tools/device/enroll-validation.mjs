// Device enrollment validation for MOBI-8
// Handles device identity verification, validation, and security checks

import { runBounded } from '../ci/lib/exec.mjs';
import { adbPath, idMatchesSerial, parseDeviceList } from '../ci/lib/adb.mjs';
import { createAdbWire } from './adb-wire.mjs';

// Device identity validation schema
export const IDENTITY_SCHEMA = {
  model: { type: 'string', optional: true, pattern: /^[A-Za-z0-9\s\-_]+$/ },
  serial: { type: 'string', optional: true, pattern: /^[A-Za-z0-9]+$/ },
  udid: { type: 'string', optional: true, pattern: /^[A-Za-z0-9\-]+$/ },
  profile: { type: 'string', optional: true }
};

// Security constraints
export const SECURITY_CONSTRAINTS = {
  // Device name validation (no shell injection)
  deviceName: /^[a-zA-Z0-9_\-]+$/,
  // Maximum length for device names
  maxNameLength: 64,
  // Maximum length for identity fields
  maxIdentityLength: 128,
  // Forbidden device names
  forbiddenNames: ['admin', 'system', 'root', 'hub', 'registry']
};

// Device capabilities for enrolled devices
export const DEFAULT_CAPABILITIES = {
  android_wireless: true,
  usb_pairing: true,
  identity_verification: true
};

// Validate device identity input
export function validateIdentityInput(identity) {
  const errors = [];
  
  if (!identity || typeof identity !== 'object') {
    errors.push('identity must be an object');
    return errors;
  }
  
  // Check each identity field
  for (const [key, value] of Object.entries(identity)) {
    if (!IDENTITY_SCHEMA[key]) {
      errors.push(`unknown identity field: ${key}`);
      continue;
    }
    
    const schema = IDENTITY_SCHEMA[key];
    
    // Check type
    if (schema.type === 'string' && typeof value !== 'string') {
      errors.push(`identity.${key} must be a string`);
      continue;
    }
    
    // Check pattern
    if (schema.pattern && !schema.pattern.test(value)) {
      errors.push(`identity.${key} contains invalid characters`);
      continue;
    }
    
    // Check length
    if (value && value.length > SECURITY_CONSTRAINTS.maxIdentityLength) {
      errors.push(`identity.${key} is too long (max ${SECURITY_CONSTRAINTS.maxIdentityLength} characters)`);
    }
  }
  
  // Require at least one identity field
  const hasIdentityField = Object.keys(identity).some(key => 
    IDENTITY_SCHEMA[key] && identity[key] && identity[key].trim() !== ''
  );
  
  if (!hasIdentityField) {
    errors.push('at least one identity field (model, serial, or udid) is required');
  }
  
  return errors;
}

// Validate device name for security
export function validateDeviceName(name) {
  const errors = [];
  
  if (!name || typeof name !== 'string') {
    errors.push('device name is required');
    return errors;
  }
  
  if (name.length === 0 || name.length > SECURITY_CONSTRAINTS.maxNameLength) {
    errors.push(`device name must be between 1 and ${SECURITY_CONSTRAINTS.maxNameLength} characters`);
  }
  
  if (!SECURITY_CONSTRAINTS.deviceName.test(name)) {
    errors.push('device name contains invalid characters (only alphanumeric, underscore, and hyphen allowed)');
  }
  
  if (SECURITY_CONSTRAINTS.forbiddenNames.includes(name.toLowerCase())) {
    errors.push(`device name "${name}" is reserved`);
  }
  
  // Check for shell injection attempts
  if (name.includes(';') || name.includes('|') || name.includes('&') || 
      name.includes('$(') || name.includes('`') || name.includes('${')) {
    errors.push('device name contains potentially dangerous characters');
  }
  
  return errors;
}

// Endpoint resolution is bounded and never connects: only already-listed, authorized host:port transports are read.
const MAX_ENDPOINTS = 8;
const ENDPOINT_READ_MS = 1_000;
const isEndpoint = id => {
  const match = /^([A-Za-z0-9._-]+):(\d{1,5})$/.exec(id);
  return !!match && id.length <= 128 && Number(match[2]) >= 1 && Number(match[2]) <= 65535;
};

// Verify device identity through ADB
// `run` is the seam a test replaces; every device read is bounded and read-only.
export async function verifyDeviceIdentity(identity, { env, adbPath: customAdbPath, run = runBounded, redactForeign = true } = {}) {
  const errors = [];
  
  try {
    const adb = customAdbPath || adbPath(env);
    
    // Only verify serial for now (UDID would require different approach)
    if (identity.serial) {
      // Prefer direct serial and serial-encoded mDNS. Never fall back after their read fails or mismatches.
      let target = identity.serial;
      let resolvedEndpoint = false;
      let attached;
      try {
        attached = parseDeviceList(await run(adb, ['devices'], { timeout: 10_000, env }));
      } catch { /* the direct getprop below reports an adb that cannot answer */ }
      const direct = attached?.find(device => device.state === 'device' && device.id === identity.serial)
        ?? attached?.find(device => device.state === 'device' && idMatchesSerial(device.id, identity.serial));
      if (direct) target = direct.id;
      else if (attached && !attached.some(device => device.id === identity.serial || idMatchesSerial(device.id, identity.serial)) && identity.model) {
        const endpoints = attached.filter(device => device.state === 'device' && isEndpoint(device.id));
        if (endpoints.length > MAX_ENDPOINTS) throw new Error('too many connected endpoints to verify');
        let match = null;
        for (const endpoint of endpoints) {
          // Only serials matching the request may reach comparison results. Other devices' properties stay local.
          let props;
          try { props = await run(adb, ['-s', endpoint.id, 'shell', 'getprop'], { timeout: ENDPOINT_READ_MS, env }); }
          catch { throw new Error('connected endpoint could not be read'); }
          const serial = /\[ro.serialno\]:\s*\[(.+)\]/.exec(props)?.[1]?.trim();
          if (serial === identity.serial) {
            if (match) throw new Error('multiple connected endpoints match the requested serial');
            match = endpoint.id;
          }
        }
        if (match) { target = match; resolvedEndpoint = true; }
      }
      // Read again after resolution, so a changed endpoint cannot authorize the Registry write.
      const properties = await run(adb, ['-s', target, 'shell', 'getprop'], { timeout: 10_000, env });
      
      // Parse properties
      const modelMatch = properties.match(/\[ro.product.model\]:\s*\[(.+)\]/);
      const manufacturerMatch = properties.match(/\[ro.product.manufacturer\]:\s*\[(.+)\]/);
      const serialMatch = properties.match(/\[ro.serialno\]:\s*\[(.+)\]/);
      
      const detectedModel = modelMatch ? modelMatch[1].trim() : null;
      const detectedManufacturer = manufacturerMatch ? manufacturerMatch[1].trim() : null;
      const detectedSerial = serialMatch ? serialMatch[1].trim() : null;
      if ((resolvedEndpoint && detectedSerial !== identity.serial)
          || (redactForeign && detectedSerial && detectedSerial !== identity.serial)) {
        return { verified: false, details: {}, errors: ['device verification failed: connected device identity changed'] };
      }
      
      // Verify serial matches
      if (detectedSerial !== identity.serial) {
        errors.push(`serial mismatch: expected ${identity.serial}, detected ${detectedSerial ?? 'none'}`);
      }
      
      // A requested model must be present as well as equal; an empty readback is not verification.
      if (identity.model && !detectedModel) {
        errors.push('model readback missing');
      } else if (identity.model && detectedModel !== identity.model) {
        errors.push(`model mismatch: expected ${identity.model}, detected ${detectedModel}`);
      }
      
      return {
        verified: errors.length === 0,
        details: {
          model: detectedModel,
          manufacturer: detectedManufacturer,
          serial: detectedSerial
        },
        errors
      };
    }
    
    return {
      verified: true,
      details: {},
      errors
    };
    
  } catch (error) {
    errors.push(`device verification failed: ${redactForeign ? 'adb read failed' : error.message}`);
    return {
      verified: false,
      details: {},
      errors
    };
  }
}

// A service-facing read, using the same comparison as enrollment but a socket that cannot start adb.
// Neither a discovery row nor a previous result is accepted as proof.
export async function verifyAndroidIdentity(identity, { env = process.env, wire, now = Date.now, transportId } = {}) {
  const hint = typeof transportId === 'string' && /^([A-Za-z0-9._-]+):(\d{1,5})$/.exec(transportId);
  if (transportId !== undefined && (!hint || transportId.length > 128 || Number(hint[2]) < 1 || Number(hint[2]) > 65535)) {
    return { outcome: 'invalid_request', verified: false, checked_at: null, observed: { serial: null, model: null, manufacturer: null } };
  }
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)
      || Object.keys(identity).some(key => !['serial', 'model'].includes(key))
      || typeof identity.serial !== 'string' || typeof identity.model !== 'string'
      || !identity.serial.trim() || !identity.model.trim() || validateIdentityInput(identity).length) {
    return { outcome: 'invalid_request', verified: false, checked_at: null, observed: { serial: null, model: null, manufacturer: null } };
  }
  const port = Number(env.HUB_ADB_SERVER_PORT) || 5037;
  const adb = typeof wire === 'function' ? wire(port) : (wire ?? createAdbWire(port));
  let state = null;
  let transportFailure = null;
  const run = async (_command, args) => {
    if (args[0] === 'devices') {
      const devices = await adb.devices();
      const matching = devices.filter(device => transportId !== undefined ? device.id === transportId : (device.id === identity.serial || idMatchesSerial(device.id, identity.serial)));
      const live = matching.filter(device => device.state === 'device');
      const selected = live.find(device => device.id === identity.serial) ?? live[0]
        ?? matching.find(device => device.id === identity.serial) ?? matching[0];
      state = selected?.state ?? 'unavailable';
      if (state !== 'device') throw new Error('device not available');
      // The enrollment comparator selects by serial. For a listed endpoint, adapt only its target selection;
      // the comparator still reads and compares the actual properties returned by that endpoint.
      return transportId === undefined ? devices.map(device => `${device.id}\t${device.state}`).join('\n') : `${identity.serial}\tdevice`;
    }
    if (state !== 'device') throw new Error('device not available');
    try { return await adb.shell(transportId ?? args[1], 'getprop'); }
    catch (error) {
      if (error?.code === 'ADB_FAIL' && error.adbRequest?.startsWith('host:transport:')) {
        const message = String(error.adbMessage ?? '').trim();
        if (/^device unauthorized(?:\.|$)/i.test(message) || /^device no permissions(?:\b|$)/i.test(message)) transportFailure = 'unauthorized';
        else if (/^device (?:offline|not found)(?:\.|$)/i.test(message) || /^device ['"].+['"] not found(?:\.|$)/i.test(message) || /^no devices?(?:\/emulators?)? found(?:\.|$)/i.test(message)) transportFailure = 'unavailable';
      }
      throw error;
    }
  };
  const result = await verifyDeviceIdentity(identity, { env, run, redactForeign: false });
  let outcome;
  if (result.verified) outcome = 'verified';
  else if (state === 'unauthorized' || state === 'no') outcome = 'unauthorized';
  else if (state !== 'device') outcome = 'unavailable';
  else if (transportFailure) outcome = transportFailure;
  else if (result.errors.some(error => error.startsWith('device verification failed:'))) outcome = 'readback_failed';
  else if (!result.details.serial || !result.details.model) outcome = 'missing_fields';
  else outcome = 'identity_mismatch';
  return {
    outcome, verified: outcome === 'verified', checked_at: new Date(now()).toISOString(),
    observed: { serial: result.details.serial ?? null, model: result.details.model ?? null, manufacturer: result.details.manufacturer ?? null },
  };
}

// Check for device collision in existing registry
export function checkDeviceCollision(identity, existingResources) {
  const collisions = [];
  
  if (!existingResources) return collisions;
  
  for (const resource of existingResources) {
    // Skip retired devices
    if (resource.retired_at) continue;
    
    // Check for serial collision
    if (identity.serial && resource.identity?.serial === identity.serial) {
      collisions.push({
        type: 'serial',
        resourceId: resource.id,
        resourceName: resource.name,
        value: identity.serial
      });
    }
    
    // Check for UDID collision
    if (identity.udid && resource.identity?.udid === identity.udid) {
      collisions.push({
        type: 'udid',
        resourceId: resource.id,
        resourceName: resource.name,
        value: identity.udid
      });
    }
    
    // Check for model collision (less strict, but log as warning)
    if (identity.model && resource.identity?.model === identity.model) {
      collisions.push({
        type: 'model',
        resourceId: resource.id,
        resourceName: resource.name,
        value: identity.model,
        severity: 'warning'
      });
    }
  }
  
  return collisions;
}

// Generate device capabilities based on identity
export function generateCapabilities(identity, baseCapabilities = DEFAULT_CAPABILITIES) {
  const capabilities = { ...baseCapabilities };
  
  // Adjust capabilities based on device type
  if (identity.model) {
    const model = identity.model.toLowerCase();
    
    // Samsung devices get special wireless capabilities
    if (model.includes('samsung') || model.includes('sm-')) {
      capabilities.samsung_wireless = true;
    }
    
    // Pixel devices get Google-specific capabilities
    if (model.includes('pixel')) {
      capabilities.google_services = true;
    }
    
    // Generic Android capabilities
    if (model.includes('android')) {
      capabilities.generic_android = true;
    }
  }
  
  return capabilities;
}

// Validate device enrollment input
export function validateEnrollmentInput(input) {
  const errors = [];
  
  // Validate device name
  const nameErrors = validateDeviceName(input.name);
  errors.push(...nameErrors.map(e => `name: ${e}`));
  
  // Validate identity
  if (input.identity) {
    const identityErrors = validateIdentityInput(input.identity);
    errors.push(...identityErrors.map(e => `identity: ${e}`));
  }
  
  // Validate host
  if (input.host && !['linux', 'mac'].includes(input.host)) {
    errors.push('host must be either "linux" or "mac"');
  }
  
  // Validate holder
  if (input.holder && typeof input.holder !== 'string') {
    errors.push('holder must be a string');
  }
  
  // Validate why
  if (input.why && typeof input.why !== 'string') {
    errors.push('why must be a string');
  }
  
  return errors;
}

// Create standardized device record for registry
export function createDeviceRecord(input, actor) {
  const now = new Date().toISOString();
  
  return {
    kind: 'phone',
    name: input.name,
    host: input.host || 'linux',
    identity: input.identity || {},
    capabilities: generateCapabilities(input.identity),
    deploy_target: false,
    seeded: false,
    created_at: now,
    actor: actor || { holder: 'hub-device', via: 'enroll' },
    why: input.why || 'device enrollment'
  };
}

// Format device verification results
export function formatVerificationResult(result) {
  const output = [];
  
  if (result.verified) {
    output.push('✓ Device identity verified successfully');
  } else {
    output.push('✗ Device identity verification failed');
    result.errors.forEach(error => output.push(`  - ${error}`));
  }
  
  if (result.details.model) {
    output.push(`  Model: ${result.details.model}`);
  }
  
  if (result.details.manufacturer) {
    output.push(`  Manufacturer: ${result.details.manufacturer}`);
  }
  
  if (result.details.serial) {
    output.push(`  Serial: ${result.details.serial}`);
  }
  
  return output.join('\n');
}

// Format collision detection results
export function formatCollisionResults(collisions) {
  if (collisions.length === 0) {
    return '✓ No device collisions detected';
  }
  
  const output = ['✗ Device collisions detected:'];
  
  collisions.forEach(collision => {
    const severity = collision.severity === 'warning' ? 'WARNING' : 'CONFLICT';
    output.push(`  ${severity}: ${collision.type} collision with device "${collision.resourceName}" (${collision.resourceId})`);
    output.push(`    Value: ${collision.value}`);
  });
  
  return output.join('\n');
}