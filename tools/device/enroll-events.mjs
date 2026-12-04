// Bloodbank lifecycle events for MOBI-8 device enrollment
// Handles emission of device enrollment events and related lifecycle tracking

import { homedir } from 'node:os';
import { join } from 'node:path';

// Bloodbank event schema for device enrollment
export const ENROLLMENT_EVENT_SCHEMA = {
  type: 'bloodbank.project.device.enrolled',
  version: '1.0.0',
  required: ['published', 'correlation_id'],
  properties: {
    published: {
      type: 'object',
      required: ['device_id', 'device_name', 'timestamp'],
      properties: {
        device_id: { type: 'string' },
        device_name: { type: 'string' },
        model: { type: 'string', optional: true },
        serial: { type: 'string', optional: true },
        udid: { type: 'string', optional: true },
        host: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' }
      }
    },
    correlation_id: { type: 'string' },
    source: { type: 'string', default: 'mobile-deploy-hub' }
  }
};

// Bloodbank event schema for device verification
export const VERIFICATION_EVENT_SCHEMA = {
  type: 'bloodbank.project.device.verified',
  version: '1.0.0',
  required: ['published', 'correlation_id'],
  properties: {
    published: {
      type: 'object',
      required: ['device_id', 'device_name', 'timestamp', 'result'],
      properties: {
        device_id: { type: 'string' },
        device_name: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
        result: { type: 'string', enum: ['success', 'failure', 'warning'] },
        details: { type: 'object', optional: true },
        errors: { type: 'array', optional: true }
      }
    },
    correlation_id: { type: 'string' },
    source: { type: 'string', default: 'mobile-deploy-hub' }
  }
};

// Bloodbank event schema for device collision
export const COLLISION_EVENT_SCHEMA = {
  type: 'bloodbank.project.device.collision',
  version: '1.0.0',
  required: ['published', 'correlation_id'],
  properties: {
    published: {
      type: 'object',
      required: ['device_name', 'timestamp', 'collisions'],
      properties: {
        device_name: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
        collisions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['type', 'value', 'existing_device_id'],
            properties: {
              type: { type: 'string', enum: ['serial', 'udid', 'model'] },
              value: { type: 'string' },
              existing_device_id: { type: 'string' },
              existing_device_name: { type: 'string' },
              severity: { type: 'string', enum: ['conflict', 'warning'], default: 'conflict' }
            }
          }
        }
      }
    },
    correlation_id: { type: 'string' },
    source: { type: 'string', default: 'mobile-deploy-hub' },
    action: { type: 'string', enum: ['rejected', 'accepted'], default: 'rejected' }
  }
};

// Event storage for testing and debugging
const eventStorage = {
  events: [],
  maxEvents: 1000,
  
  add: function(event) {
    this.events.push({
      ...event,
      received_at: new Date().toISOString()
    });
    
    // Keep only recent events
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(-this.maxEvents);
    }
  },
  
  clear: function() {
    this.events = [];
  },
  
  get: function(filter = {}) {
    let filtered = [...this.events];
    
    if (filter.type) {
      filtered = filtered.filter(e => e.type === filter.type);
    }
    
    if (filter.device_name) {
      filtered = filtered.filter(e => e.published?.device_name === filter.device_name);
    }
    
    if (filter.since) {
      filtered = filtered.filter(e => new Date(e.received_at) >= new Date(filter.since));
    }
    
    return filtered;
  }
};

// Get Bloodbank executable path
function getBloodbankPath(env = process.env) {
  // Check for custom bloodbank path in environment
  if (env.HUB_BLOODBANK_PATH) {
    return env.HUB_BLOODBANK_PATH;
  }
  
  // Default path in user's local bin
  const home = env.HOME || homedir();
  return join(home, '.local/bin/bb-emit');
}

// Validate event against schema
function validateEvent(event, schema) {
  const errors = [];
  
  // Check required fields
  for (const field of schema.required) {
    if (event[field] === undefined || event[field] === null) {
      errors.push(`missing required field: ${field}`);
    }
  }
  
  // Check field types and values
  if (schema.properties) {
    for (const [field, fieldSchema] of Object.entries(schema.properties)) {
      const value = event[field];
      
      if (fieldSchema.optional && (value === undefined || value === null)) {
        continue;
      }
      
      // Type validation
      if (fieldSchema.type === 'string' && typeof value !== 'string') {
        errors.push(`field ${field} must be a string`);
      }
      
      if (fieldSchema.type === 'number' && typeof value !== 'number') {
        errors.push(`field ${field} must be a number`);
      }
      
      if (fieldSchema.type === 'array' && !Array.isArray(value)) {
        errors.push(`field ${field} must be an array`);
      }
      
      if (fieldSchema.type === 'object' && value !== null && typeof value !== 'object') {
        errors.push(`field ${field} must be an object`);
      }
      
      // Enum validation
      if (fieldSchema.enum && !fieldSchema.enum.includes(value)) {
        errors.push(`field ${field} must be one of: ${fieldSchema.enum.join(', ')}`);
      }
      
      // Format validation (basic)
      if (fieldSchema.format === 'date-time' && typeof value === 'string') {
        if (isNaN(Date.parse(value))) {
          errors.push(`field ${field} must be a valid date-time`);
        }
      }
    }
  }
  
  return errors;
}

// Emit Bloodbank event
export async function emitBloodbankEvent(event, { env = process.env, dryRun = false } = {}) {
  try {
    // Validate event
    const schema = ENROLLMENT_EVENT_SCHEMA; // Default schema
    if (event.type === 'bloodbank.project.device.verified') {
      schema = VERIFICATION_EVENT_SCHEMA;
    } else if (event.type === 'bloodbank.project.device.collision') {
      schema = COLLISION_EVENT_SCHEMA;
    }
    
    const validationErrors = validateEvent(event, schema);
    if (validationErrors.length > 0) {
      throw new Error(`event validation failed: ${validationErrors.join(', ')}`);
    }
    
    // Store event for debugging
    eventStorage.add(event);
    
    if (dryRun) {
      console.log('[DRY RUN] Would emit Bloodbank event:', JSON.stringify(event, null, 2));
      return { success: true, event };
    }
    
    // Get bb-emit path
    const bbEmitPath = getBloodbankPath(env);
    
    // Import exec module and run bb-emit
    const { runBounded } = await import('../ci/lib/exec.mjs');
    
    const eventJson = JSON.stringify([event]);
    const result = await runBounded(bbEmitPath, [], {
      input: eventJson,
      timeout: 30000,
      env
    });
    
    return {
      success: true,
      event,
      output: result
    };
    
  } catch (error) {
    console.error('Failed to emit Bloodbank event:', error.message);
    
    return {
      success: false,
      event,
      error: error.message
    };
  }
}

// Create enrollment event
export function createEnrollmentEvent(deviceRecord, correlationId) {
  return {
    type: 'bloodbank.project.device.enrolled',
    published: {
      device_id: deviceRecord.id,
      device_name: deviceRecord.name,
      model: deviceRecord.identity?.model,
      serial: deviceRecord.identity?.serial,
      udid: deviceRecord.identity?.udid,
      host: deviceRecord.host,
      timestamp: new Date().toISOString()
    },
    correlation_id: correlationId || `enroll-${deviceRecord.id}-${Date.now()}`,
    source: 'mobile-deploy-hub'
  };
}

// Create verification event
export function createVerificationEvent(deviceRecord, result, correlationId) {
  return {
    type: 'bloodbank.project.device.verified',
    published: {
      device_id: deviceRecord.id,
      device_name: deviceRecord.name,
      timestamp: new Date().toISOString(),
      result: result.verified ? 'success' : 'failure',
      details: result.details,
      errors: result.errors || []
    },
    correlation_id: correlationId || `verify-${deviceRecord.id}-${Date.now()}`,
    source: 'mobile-deploy-hub'
  };
}

// Create collision event
export function createCollisionEvent(deviceName, collisions, action, correlationId) {
  return {
    type: 'bloodbank.project.device.collision',
    published: {
      device_name: deviceName,
      timestamp: new Date().toISOString(),
      collisions: collisions.map(collision => ({
        type: collision.type,
        value: collision.value,
        existing_device_id: collision.resourceId,
        existing_device_name: collision.resourceName,
        severity: collision.severity || 'conflict'
      }))
    },
    correlation_id: correlationId || `collision-${deviceName}-${Date.now()}`,
    source: 'mobile-deploy-hub',
    action
  };
}

// Emit device enrollment event
export async function emitEnrollmentEvent(deviceRecord, { env = process.env, dryRun = false } = {}) {
  const event = createEnrollmentEvent(deviceRecord);
  return await emitBloodbankEvent(event, { env, dryRun });
}

// Emit device verification event
export async function emitVerificationEvent(deviceRecord, result, { env = process.env, dryRun = false } = {}) {
  const event = createVerificationEvent(deviceRecord, result);
  return await emitBloodbankEvent(event, { env, dryRun });
}

// Emit device collision event
export async function emitCollisionEvent(deviceName, collisions, action, { env = process.env, dryRun = false } = {}) {
  const event = createCollisionEvent(deviceName, collisions, action);
  return await emitBloodbankEvent(event, { env, dryRun });
}

// Get event history for debugging
export function getEventHistory(filter = {}) {
  return eventStorage.get(filter);
}

// Clear event history
export function clearEventHistory() {
  eventStorage.clear();
}

// Get event statistics
export function getEventStats() {
  const stats = {
    total: eventStorage.events.length,
    byType: {},
    byDay: {}
  };
  
  eventStorage.events.forEach(event => {
    // Count by type
    stats.byType[event.type] = (stats.byType[event.type] || 0) + 1;
    
    // Count by day
    const day = new Date(event.received_at).toISOString().split('T')[0];
    stats.byDay[day] = (stats.byDay[day] || 0) + 1;
  });
  
  return stats;
}

// Test event emission (for testing without real Bloodbank)
export function testEventEmission() {
  return {
    emitBloodbankEvent: async (event, options = {}) => {
      console.log('[TEST] Mock event emission:', event);
      return { success: true, event };
    },
    getEventHistory: () => eventStorage.get(),
    clearEventHistory: () => eventStorage.clear()
  };
}