import { openManager } from './pi-manager.js';
import { switchCurrentSessionModelFlow } from './model-ui.js';
import { publishedBundleSync } from './bundle.js';
import { MANAGER_HOME } from './storage.js';
import { errorMessage } from './errors.js';
const subcommands = [
    { value: 'model', description: 'Switch the current session model' },
    { value: 'preset', description: 'Choose a staging preset to manage' },
    { value: 'packages', description: 'Open the Packages tab' },
    { value: 'add', description: 'Add a package to staging (optional source)' },
    { value: 'context', description: 'Open the Context tab' },
];
const subcommandHint = subcommands.map(item => item.value).join('|');
/** Pi extension entry point. Registration has no filesystem/process side effects.
 * The manager is installed as its own package, so it usually runs without a
 * snapshot shim: it reads the published binding once, at startup, which keeps
 * the same "one publication per session" rule a generated entry would.
 */
export default function managerExtension(pi, loaded) {
    let binding = loaded;
    // Resolved on first use (the first event or command), so registration itself
    // stays free of filesystem work while a session never sees a newer publication.
    const bound = () => {
        if (binding === undefined)
            binding = publishedBundleSync();
        return binding ?? undefined;
    };
    let open = false;
    pi.registerCommand('manager', {
        description: `[${subcommandHint}] Open pi-manager`,
        getArgumentCompletions: prefix => {
            const matches = subcommands.filter(item => item.value.startsWith(prefix.trimStart()));
            return matches.length ? matches.map(item => ({ ...item, label: item.value })) : null;
        },
        handler: async (args, ctx) => {
            if (!ctx.hasUI || (ctx.mode !== 'tui' && ctx.mode !== 'rpc')) {
                ctx.ui.notify('/manager requires Pi interactive UI (or an RPC client with dialogs).', 'warning');
                return;
            }
            if (!ctx.isIdle()) {
                ctx.ui.notify('Wait for the current agent run to finish before opening /manager.', 'warning');
                return;
            }
            if (open) {
                ctx.ui.notify('/manager is already open.', 'warning');
                return;
            }
            const input = args.trim();
            const [name] = input.split(/\s+/, 1);
            const entry = subcommands.find(item => item.value === name)?.value;
            const source = input.slice(name.length).trim();
            if (name && (!entry || (source && entry !== 'add'))) {
                ctx.ui.notify(`Usage: /manager [${subcommandHint}]. Only add accepts a package source.`, 'warning');
                return;
            }
            const managerBundle = entry === 'model' ? undefined : bound();
            if (managerBundle && managerBundle.managerHome !== MANAGER_HOME) {
                ctx.ui.notify('PI_MANAGER_HOME differs from the registered package. Reinstall the manager bundle for this home.', 'error');
                return;
            }
            open = true;
            const setCurrentModel = model => pi.setModel(model);
            try {
                if (entry === 'model')
                    await switchCurrentSessionModelFlow(ctx, setCurrentModel);
                else
                    await openManager(ctx, managerBundle, setCurrentModel, { entry, packageSource: source || undefined });
            }
            catch (error) {
                ctx.ui.notify(errorMessage(error), 'error');
            }
            finally {
                open = false;
                ctx.ui.setStatus('pi-manager-operation', undefined);
            }
        },
    });
    pi.on('session_start', (_event, ctx) => {
        if (ctx.hasUI)
            ctx.ui.setStatus('pi-manager', `manager:${bound()?.profile || 'none'} · /manager`);
    });
    pi.on('before_agent_start', event => {
        const loadedBundle = bound();
        if (!loadedBundle?.contexts.length)
            return;
        // One dedicated public prompt section, not a replacement of Pi's prompt or
        // another extension's sections. Bound at startup with the package snapshot.
        event.systemPromptOptions.sections.pi_manager_context = loadedBundle.contexts
            .map(context => `# ${context.name}\n\n${context.content}`).join('\n\n');
    });
}
