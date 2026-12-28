import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const parse = (path) => JSON.parse(execFileSync('ruby', ['-rpsych', '-rjson', '-e', 'puts JSON.generate(Psych.safe_load_file(ARGV.fetch(0)))', path], { encoding: 'utf8' }));
const workflow = parse('.github/workflows/mobile-deploy.yml');
const action = parse('actions/hub/action.yml');
const expr = (s) => `\${{ ${s} }}`;
const expected = {
  gate: [undefined, "inputs.play_readback == '' && !inputs.play_listing"],
  'preflight-ios': ['gate', "needs.gate.outputs.ios_lane == 'run'"],
  plan: [['gate', 'preflight-ios'], "!cancelled() && needs.gate.result == 'success' && (needs.preflight-ios.result == 'success' || needs.preflight-ios.result == 'skipped')"],
  android: ['plan', "!cancelled() && needs.plan.result == 'success' && needs.plan.outputs.run_android == 'true'"],
  'ios-export': [['gate', 'plan'], "!cancelled() && needs.plan.result == 'success' && needs.plan.outputs.run_ios_export == 'true'"],
  ios: [['gate', 'plan', 'ios-export'], "!cancelled() && needs.plan.result == 'success' && needs.plan.outputs.run_ios == 'true' && (needs.ios-export.result == 'success' || needs.ios-export.result == 'skipped')"],
  'deliver-android': [['gate', 'plan', 'android'], "!cancelled() && needs.plan.result == 'success' && (needs.android.result == 'success' || needs.android.result == 'failure')"],
  'deliver-ios': [['gate', 'plan', 'ios-export', 'ios'], "!cancelled() && needs.plan.result == 'success' && (needs.ios.result == 'success' || needs.ios.result == 'failure')"],
  announce: [['gate', 'preflight-ios', 'plan', 'android', 'ios-export', 'ios', 'deliver-android', 'deliver-ios'], "always() && inputs.play_readback == '' && !inputs.play_listing"],
  'play-readback': [undefined, "inputs.play_readback != ''"],
  'play-listing': [undefined, 'inputs.play_listing'],
};
const hubs = (job) => job.steps.filter((s) => s.uses?.startsWith('delorenj/mobile-deploy-hub/actions/hub@'));

test('job graph and exact guards remain unchanged, including unknown status refusal', () => {
  assert.deepEqual(Object.keys(workflow.jobs), Object.keys(expected));
  for (const [name, [needs, condition]] of Object.entries(expected)) {
    assert.deepEqual(workflow.jobs[name].needs, needs, name);
    assert.equal(workflow.jobs[name].if, expr(condition), name);
  }
});

test('mandatory handoffs use job outputs and trusted action inputs, never artifact fallback', () => {
  const producers = ['gate', 'plan', 'android', 'ios-export', 'ios', 'deliver-android', 'deliver-ios'];
  for (const name of producers) {
    const step = name === 'android' ? 'handoff' : 'hub';
    assert.equal(workflow.jobs[name].outputs.handoff, expr(`steps.${step}.outputs.handoff`), name);
    assert.ok(workflow.jobs[name].steps.some((s) => s.id === step && s.uses?.includes('/actions/hub@')), name);
  }
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of hubs(job)) {
      // The release's pin commit moves every hub step to the tag being released; all of them carry one exact version.
      assert.match(step.uses, /^delorenj\/mobile-deploy-hub\/actions\/hub@v\d+\.\d+\.\d+$/);
      assert.equal(step.uses, hubs(workflow.jobs.gate)[0].uses);
      assert.equal(step.with.github_token, expr('github.token'), `${name}:${step.with.command}`);
      if (job.needs) assert.equal(step.with.needs, expr('toJSON(needs)'), `${name}:${step.with.command}`);
    }
    for (const step of job.steps.filter((s) => s.uses?.startsWith('actions/download-artifact@') || s.uses?.startsWith('actions/upload-artifact@'))) {
      assert.doesNotMatch(JSON.stringify(step.with), /gate-out|plan-out|android-out|ios-receipt|ios-out|deliver-android-out|deliver-ios-out/, name);
    }
  }
  const artifactSteps = Object.values(workflow.jobs).flatMap((j) => j.steps.filter((s) => /^actions\/(upload|download)-artifact@/.test(s.uses ?? '')));
  assert.deepEqual(artifactSteps, [], 'GitHub artifact storage is never used; recovery evidence stays on big-chungus');
  const kept = workflow.jobs.android.steps.filter((s) => s.with?.command === 'evidence-retain').map((s) => s.with.evidence.split(':')[0]);
  assert.deepEqual(kept, ['play-recovery', 'release-recovery', 'play-bundle']);
  assert.ok(workflow.jobs.android.steps.some((s) => s.with?.command === 'evidence-restore'));
});

test('composite consumes before hub and publishes afterwards without suppressing errors', () => {
  assert.equal(action.outputs.handoff.value, expr('steps.publish.outputs.handoff'));
  const [consume, hub, publish] = action.runs.steps;
  assert.deepEqual(action.runs.steps.map((s) => s.id), ['consume', 'hub', 'publish']);
  assert.match(consume.run, /workflow-handoff-cli\.mjs" consume/);
  assert.match(hub.run, /node "\$HUB_TOOL" "\$HUB_COMMAND"/);
  assert.equal(hub.if, expr("inputs.command != 'handoff-publish'"));
  assert.equal(publish.if, expr('always()'));
  assert.match(publish.run, /workflow-handoff-cli\.mjs" publish/);
  for (const s of [consume, publish]) {
    assert.notEqual(s['continue-on-error'], true);
    for (const [key, value] of Object.entries({ HUB_COMMAND: 'inputs.command', HUB_ACTION_PATH: 'github.action_path', HUB_REF: 'github.action_ref', HUB_NEEDS: 'inputs.needs', HUB_BUILD_SHA: 'inputs.build_sha', HUB_VERSION: 'inputs.version', HUB_SCOPE: 'inputs.scope', GH_TOKEN: 'inputs.github_token' })) assert.equal(s.env[key], expr(value), key);
  }
  assert.equal(publish.env.HUB_PUBLISHED_BUILD_SHA, expr('steps.hub.outputs.build_sha'));
  assert.equal(publish.env.HUB_PUBLISHED_VERSION, expr('steps.hub.outputs.version'));
});

test('fixed metadata steps expose only trusted published chunks for plan and external lanes', () => {
  for (const name of ['plan', 'android', 'announce', 'play-listing', 'play-readback']) {
    const steps = workflow.jobs[name].steps;
    const producer = name === 'android' ? 'handoff' : 'hub';
    const hubIndex = steps.findIndex(s => s.id === producer);
    assert.ok(hubIndex >= 0, name);
    for (let i = 1; i <= 12; i++) {
      const key = `evidence_${String(i).padStart(2, '0')}`;
      assert.equal(action.outputs[key].value, expr(`steps.publish.outputs.${key}`));
      const matches = steps.filter(s => s.name === expr(`steps.${producer}.outputs.${key}`));
      assert.equal(matches.length, 1, `${name} ${key}`);
      assert.ok(steps.indexOf(matches[0]) > hubIndex);
      assert.equal(matches[0].if, expr(`always() && steps.${producer}.outputs.${key} != ''`));
      assert.equal(matches[0].run, ':');
    }
  }
});

test('Android consumes plan before commands and publishes once after Play and Release', () => {
  const steps = workflow.jobs.android.steps;
  const commands = hubs(workflow.jobs.android).map((s) => s.with.command);
  assert.deepEqual(commands, ['evidence-restore', 'android', 'play', 'evidence-retain', 'evidence-retain', 'release', 'evidence-retain', 'handoff-publish']);
  const final = steps.findIndex((s) => s.id === 'handoff');
  assert.equal(steps.length - final - 1, 12);
  assert.equal(steps[final].if, expr('always()'));
  for (const command of ['android', 'play', 'release', 'handoff-publish']) {
    const step = steps.find((s) => s.with?.command === command);
    assert.equal(step.with.needs, expr('toJSON(needs)'));
    assert.equal(step.with.build_sha, expr('needs.plan.outputs.build_sha'));
    assert.equal(step.with.version, expr('needs.plan.outputs.version'));
  }
});
