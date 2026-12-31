import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionCommandContext, KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent';
import type { Component, TUI } from '@earendil-works/pi-tui';
import { getKeybindings } from '@earendil-works/pi-tui';
import { checklist } from '../src/pi-ui.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-manager-model-ui-')));
const agent = join(root, 'agent');
await mkdir(agent, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_MANAGER_HOME = join(root, 'manager');
const ui = await import('../src/model-ui.js');
const config = await import('../src/model-config.js');
after(() => rm(root, { recursive: true, force: true }));

type Step =
  | { kind: 'select'; contains?: string; cancel?: boolean; check?: (title: string, options: string[]) => void; before?: () => Promise<void> }
  | { kind: 'input'; value?: string; before?: () => Promise<void> };

function fakeContext(steps: Step[]) {
  const titles: string[] = [];
  const notes: string[] = [];
  const ctx = {
    mode: 'rpc',
    ui: {
      select: async (title: string, options: string[]) => {
        const step = steps.shift();
        if (!step || step.kind !== 'select') throw new Error(`Expected select: ${title}\nGot: ${JSON.stringify(step)}`);
        titles.push(title);
        step.check?.(title, options);
        if (step.before) await step.before();
        if (step.cancel) return undefined;
        if (step.contains) {
          const found = options.find(option => option.includes(step.contains!));
          if (!found) throw new Error(`No option matching ${step.contains}:\n${options.join('\n')}`);
          return found;
        }
        return options[0];
      },
      input: async (title: string) => {
        const step = steps.shift();
        if (!step || step.kind !== 'input') throw new Error(`Expected input: ${title}\nGot: ${JSON.stringify(step)}`);
        titles.push(title);
        if (step.before) await step.before();
        return step.value;
      },
      editor: async () => undefined,
      confirm: async () => true,
      notify: (message: string, level?: string) => { notes.push(`${level ?? 'info'}: ${message}`); },
      setStatus: () => {},
    },
    modelRegistry: { getModelsOfType: () => [], getAvailable: () => [] },
    scopedModels: [],
    model: undefined,
    isIdle: () => true,
  } as unknown as ExtensionCommandContext;
  return { ctx, steps, titles, notes };
}

function tuiHost() {
  let component: Component | undefined;
  const tui = { requestRender() {} } as unknown as TUI;
  const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
  const keys = getKeybindings() as KeybindingsManager;
  const ctx = {
    mode: 'tui',
    ui: {
      custom: <T>(factory: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: (result: T) => void) => Component | Promise<Component>) => new Promise<T>(resolve => {
        component = factory(tui, theme, keys, resolve) as Component;
      }),
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, component: () => { assert.ok(component); return component; } };
}

test('model rows expose global controls and provider/model entries', async () => {
  const models = await config.readModels();
  const settings = await config.readSettings();
  assert.deepEqual(ui.buildModelRows(models, settings).map(row => row.id), [
    'model:switch-current', 'model:page:providers', 'model:page:models', 'model:defaults', 'model:enabled',
    'model:add-override', 'model:raw',
  ]);
  const pages = ui.buildModelPages(models, settings);
  assert.deepEqual(pages.root.map(row => row.id), ui.buildModelRows(models, settings).map(row => row.id));
  assert.deepEqual(pages.providers, []);
  assert.deepEqual(pages.models, []);
  assert.match(ui.modelGlobalStatus(models, settings), /0 providers · 0 models · default \(not set\)/);
  assert.match(ui.modelGlobalStatus(models, settings), /\/reload or restart/);
});

test('add provider and model flows edit fields, normalize defaults, and write backups', async () => {
  const provider = fakeContext([
    { kind: 'input', value: 'local' },
    { kind: 'select', contains: 'Name:' },
    { kind: 'input', value: 'Local relay' },
    { kind: 'select', contains: 'Base URL:' },
    { kind: 'input', value: 'https://example.com/v1' },
    { kind: 'select', contains: 'Save changes' },
  ]);
  await ui.addProviderFlow(provider.ctx);
  assert.equal(provider.steps.length, 0);
  assert.ok(provider.titles.some(title => title.includes('Provider local')));
  assert.ok(provider.notes.some(note => note.includes('Provider local saved')));

  const afterProvider = await config.readModels();
  assert.equal(afterProvider.value?.providers?.local.name, 'Local relay');
  assert.equal(afterProvider.value?.providers?.local.baseUrl, 'https://example.com/v1');
  assert.equal(afterProvider.value?.providers?.local.api, 'openai-completions');

  const model = fakeContext([
    { kind: 'input', value: 'fast' },
    { kind: 'select', contains: 'Name:' },
    { kind: 'input', value: 'Fast model' },
    { kind: 'select', contains: 'Context window:' },
    { kind: 'input', value: '200000' },
    { kind: 'select', contains: 'Save changes' },
  ]);
  await ui.addModelFlow(model.ctx, 'local');
  assert.equal(model.steps.length, 0);
  const afterModel = await config.readModels();
  const saved = afterModel.value?.providers?.local.models?.[0];
  assert.deepEqual(saved, {
    id: 'fast', name: 'Fast model', reasoning: false, input: ['text'],
    contextWindow: 200000, maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  const settings = await config.readSettings();
  const rows = ui.buildModelRows(afterModel, settings);
  assert.ok(rows.some(row => row.id === 'model:page:providers'));
  assert.ok(rows.some(row => row.id === 'model:page:models'));
  const pages = ui.buildModelPages(afterModel, settings);
  assert.ok(pages.providers.some(row => row.id === 'model:provider:local' && row.editable));
  assert.ok(pages.models.some(row => row.id === 'model:entry:local/fast' && row.editable));

  const sourceDoc = await config.readModels();
  const sourceFast = sourceDoc.value?.providers?.local.models?.find(model => model.id === 'fast');
  assert.ok(sourceFast);
  config.setModel(sourceDoc.value!, 'local', { ...sourceFast, api: 'openai-responses', baseUrl: 'https://source.example/v1' });
  await config.writeModels(sourceDoc.value!, { expectedRevision: sourceDoc.revision });

  const reused = fakeContext([
    { kind: 'input', value: 'flash' },
    { kind: 'select', contains: 'Apply general config from model' },
    { kind: 'select', contains: 'local/fast' },
    { kind: 'select', contains: 'Save changes' },
  ]);
  await ui.addModelFlow(reused.ctx, 'local');
  assert.equal(reused.steps.length, 0);
  assert.ok(reused.notes.some(note => note.includes('Applied general config from local/fast')));
  const reusedModels = await config.readModels();
  const flash = reusedModels.value?.providers?.local.models?.find(model => model.id === 'flash');
  assert.ok(flash);
  assert.equal(flash.name, undefined);
  assert.equal(flash.reasoning, saved.reasoning);
  assert.deepEqual(flash.input, saved.input);
  assert.equal(flash.contextWindow, saved.contextWindow);
  assert.equal(flash.maxTokens, saved.maxTokens);
  assert.deepEqual(flash.cost, saved.cost);
  assert.equal(flash.api, undefined);
  assert.equal(flash.baseUrl, undefined);
});

test('current-session model switching uses only scoped available models and does not write defaults', async () => {
  const current = { provider: 'opencode', id: 'fast', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: true };
  const scopedTarget = { provider: 'opencode', id: 'balanced', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: true };
  const outsideScope = { provider: 'opencode', id: 'other', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: true };
  const h = fakeContext([{ kind: 'select', contains: 'opencode/balanced' }]);
  Object.assign(h.ctx, {
    model: current,
    scopedModels: [{ model: current }, { model: scopedTarget }],
    modelRegistry: { getAvailable: () => [current, scopedTarget, outsideScope] },
  });
  const select = h.ctx.ui.select;
  h.ctx.ui.select = async (title, options) => {
    const modelOptions = options.filter(option => option.includes('opencode/'));
    assert.equal(modelOptions.length, 2);
    assert.ok(options.some(option => option.includes('opencode/fast (current)')));
    assert.ok(modelOptions.every(option => !option.includes('opencode/other')));
    return select(title, options);
  };
  let switched: unknown;
  await ui.switchCurrentSessionModelFlow(h.ctx, async model => { switched = model; return true; });
  assert.equal(switched, scopedTarget);
  assert.match(h.titles[0], /^Models — 2 enabled/);
  assert.equal((await config.readSettings()).exists, false);
  assert.ok(h.notes.some(note => note.includes('Current session now uses opencode/balanced')));

  const unauthenticated = fakeContext([{ kind: 'select', contains: 'local/fast' }]);
  Object.assign(unauthenticated.ctx, {
    modelRegistry: { getAvailable: () => [{ ...scopedTarget, provider: 'local', id: 'fast' }] },
    scopedModels: [],
  });
  await ui.switchCurrentSessionModelFlow(unauthenticated.ctx, async () => false);
  assert.ok(unauthenticated.notes.some(note => note.includes('authentication is not configured')));
});

test('defaults and enabled models flows write settings without touching models.json', async () => {
  const defaults = fakeContext([
    { kind: 'select', contains: 'Pick from configured models' },
    { kind: 'select', contains: 'local/fast' },
    { kind: 'select', contains: 'Default thinking level:' },
    { kind: 'select', contains: 'high' },
    { kind: 'select', contains: 'Save changes' },
  ]);
  await ui.defaultsFlow(defaults.ctx);
  assert.equal(defaults.steps.length, 0);
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')), {
    defaultProvider: 'local', defaultModel: 'fast', defaultThinkingLevel: 'high',
  });

  const before = await readFile(join(agent, 'models.json'), 'utf8');
  const enabled = fakeContext([
    { kind: 'select', contains: '+ Add pattern' },
    { kind: 'input', value: 'local/*' },
    { kind: 'select', contains: 'Save changes' },
  ]);
  await ui.enabledFlow(enabled.ctx);
  assert.equal(enabled.steps.length, 0);
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')), {
    defaultProvider: 'local', defaultModel: 'fast', defaultThinkingLevel: 'high', enabledModels: ['local/*'],
  });
  assert.equal(await readFile(join(agent, 'models.json'), 'utf8'), before);
  assert.ok(enabled.notes.some(note => note.includes('/model still lists every available model')));
});

test('model manager adds/removes enabled models and sets defaults with immediate list refresh', async () => {
  await writeFile(join(agent, 'settings.json'), '{}\n');
  const alpha = { provider: 'local', id: 'alpha', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: false };
  const beta = { provider: 'local', id: 'beta', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: false };
  const gamma = { provider: 'local', id: 'gamma', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: false };
  let switched: unknown;
  const flow = fakeContext([
    {
      kind: 'select', contains: 'Remove enabled model',
      check: (_title, options) => {
        assert.ok(options.some(option => option.includes('local/alpha')));
        assert.ok(options.some(option => option.includes('local/beta')));
        assert.ok(options.some(option => option.includes('local/gamma')));
      },
    },
    { kind: 'select', contains: 'local/beta' },
    {
      kind: 'select', contains: 'Add enabled models',
      check: (title, options) => {
        assert.match(title, /2 enabled/);
        assert.ok(!options.some(option => option.includes('local/beta')));
        assert.ok(options.some(option => option.includes('local/alpha')));
        assert.ok(options.some(option => option.includes('local/gamma')));
      },
    },
    { kind: 'select', contains: 'Add all new' },
    {
      kind: 'select', contains: 'Set default model',
      check: (title, options) => {
        assert.match(title, /3 enabled/);
        assert.ok(options.some(option => option.includes('local/beta')));
      },
    },
    { kind: 'select', contains: 'local/gamma' },
    {
      kind: 'select', cancel: true,
      check: (title, options) => {
        assert.match(title, /default local\/gamma/);
        assert.ok(options.some(option => option.includes('local/gamma (default)')));
      },
    },
  ]);
  Object.assign(flow.ctx, {
    modelRegistry: { getAvailable: () => [gamma, beta, alpha] },
    scopedModels: [],
  });
  await ui.switchCurrentSessionModelFlow(flow.ctx, async model => { switched = model; return true; });
  assert.equal(flow.steps.length, 0);
  assert.equal(switched, undefined);
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')), {
    defaultProvider: 'local', defaultModel: 'gamma',
    enabledModels: ['local/alpha', 'local/beta', 'local/gamma'],
  });
  assert.ok(flow.notes.some(note => note.includes('Removed local/beta from enabled models')));
  assert.ok(flow.notes.some(note => note.includes('Enabled models saved')));
  assert.ok(flow.notes.some(note => note.includes('Default model set to local/gamma')));
  assert.ok(flow.notes.every(note => !note.includes('/reload')));
});

test('model manager protects the default model and keeps at least one enabled model', async () => {
  await writeFile(join(agent, 'settings.json'), JSON.stringify({
    defaultProvider: 'local', defaultModel: 'alpha', enabledModels: ['local/alpha', 'local/beta'],
  }) + '\n');
  const alpha = { provider: 'local', id: 'alpha', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: false };
  const beta = { provider: 'local', id: 'beta', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: false };
  const host = fakeContext([
    { kind: 'select', contains: 'Remove enabled model' },
    { kind: 'select', contains: 'local/alpha' },
    { kind: 'select', cancel: true },
  ]);
  Object.assign(host.ctx, { modelRegistry: { getAvailable: () => [alpha, beta] }, scopedModels: [] });
  await ui.switchCurrentSessionModelFlow(host.ctx, async () => true);
  assert.ok(host.notes.some(note => note.includes('Cannot remove local/alpha') && note.includes('default model')));
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')).enabledModels, ['local/alpha', 'local/beta']);

  await writeFile(join(agent, 'settings.json'), JSON.stringify({ enabledModels: ['local/alpha'] }) + '\n');
  const single = fakeContext([
    { kind: 'select', contains: 'Remove enabled model' },
    { kind: 'select', contains: 'local/alpha' },
    { kind: 'select', cancel: true },
  ]);
  Object.assign(single.ctx, { modelRegistry: { getAvailable: () => [alpha, beta] }, scopedModels: [] });
  await ui.switchCurrentSessionModelFlow(single.ctx, async () => true);
  assert.ok(single.notes.some(note => note.includes('Keep at least one enabled model')));
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')).enabledModels, ['local/alpha']);
});

test('model manager expands a settings-derived scope when enabling models beyond the startup scope', async () => {
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ enabledModels: ['local/alpha'] }) + '\n');
  const alpha = { provider: 'local', id: 'alpha', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: false };
  const beta = { provider: 'local', id: 'beta', input: ['text'], contextWindow: 100000, maxTokens: 10000, reasoning: false };
  const flow = fakeContext([
    {
      kind: 'select', contains: 'Add enabled models',
      check: (title, options) => {
        assert.match(title, /1 enabled/);
        assert.ok(options.some(option => option.includes('local/alpha')));
        assert.ok(!options.some(option => option.includes('local/beta')));
      },
    },
    { kind: 'select', contains: 'Add all new' },
    { kind: 'select', cancel: true, check: (_title, options) => assert.ok(options.some(option => option.includes('local/beta'))) },
  ]);
  Object.assign(flow.ctx, {
    modelRegistry: { getAvailable: () => [alpha, beta] },
    scopedModels: [{ model: alpha }],
  });
  await ui.switchCurrentSessionModelFlow(flow.ctx, async () => true);
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')).enabledModels, ['local/alpha', 'local/beta']);
});

test('a save conflict is shown and never overwrites the external file', async () => {
  const flow = fakeContext([
    {
      kind: 'input', value: 'other',
      before: async () => writeFile(join(agent, 'models.json'), '{"providers":{}}\n'),
    },
    { kind: 'select', contains: 'Name:' },
    { kind: 'input', value: 'Other' },
    { kind: 'select', contains: 'Base URL:' },
    { kind: 'input', value: 'https://example.com/v1' },
    { kind: 'select', contains: 'Save changes' },
    { kind: 'select', contains: 'Back' },
    { kind: 'select', contains: 'Cancel' },
  ]);
  await ui.addProviderFlow(flow.ctx);
  assert.equal(flow.steps.length, 0);
  assert.ok(flow.titles.some(title => title.includes('changed outside pi-manager')));
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'models.json'), 'utf8')), { providers: {} });
});

test('checklist starts empty, A selects every new model, and disabled rows stay disabled', async () => {
  const host = tuiHost();
  const result = checklist(host.ctx, 'Add models', [
    { label: 'alpha', value: 'alpha' },
    { label: 'beta', value: 'beta' },
    { label: 'configured', value: 'configured', disabled: true },
  ]);
  const component = host.component();
  assert.ok(component.render(80).some(line => line.includes('[ ] alpha')));
  assert.equal(component.render(80).some(line => line.includes('[x] alpha')), false);
  component.handleInput!('A');
  assert.ok(component.render(80).some(line => line.includes('[x] alpha')));
  assert.ok(component.render(80).some(line => line.includes('configured')));
  component.handleInput!('N');
  assert.equal(component.render(80).some(line => line.includes('[x] alpha')), false);
  component.handleInput!('A');
  component.handleInput!('\r');
  assert.deepEqual(await result, ['alpha', 'beta']);

  const rpc = fakeContext([
    { kind: 'select', contains: 'Choose by number' },
    { kind: 'select', contains: 'Back' },
    { kind: 'input', value: '' },
  ]);
  assert.deepEqual(await checklist(rpc.ctx, 'Add models', [
    { label: 'alpha', value: 'alpha' },
    { label: 'beta', value: 'beta' },
  ]), []);
  const all = fakeContext([{ kind: 'select', contains: 'Add all new' }]);
  assert.deepEqual(await checklist(all.ctx, 'Add models', [
    { label: 'alpha', value: 'alpha' },
    { label: 'beta', value: 'beta' },
  ]), ['alpha', 'beta']);
});
